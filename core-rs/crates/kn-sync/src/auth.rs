//! 同步请求 HMAC-SHA256 签名、常量时间校验、Nonce 重放拦截与对端能力握手校验。
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use hmac::{Hmac, Mac};
use kn_kernel::{
    KnError, KnResult, PeerHandshakeInput, SignedSyncHeaders, VerifySyncRequestInput,
    PRIORITY_SCALE_ASCENDING, SYNC_CLOCK_TOLERANCE_MS,
};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use uuid::Uuid;

type HmacSha256 = Hmac<Sha256>;

fn to_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn from_hex_32(hex: &str) -> Option<[u8; 32]> {
    if hex.len() != 64 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let mut out = [0u8; 32];
    for (idx, chunk) in hex.as_bytes().as_chunks::<2>().0.iter().enumerate() {
        let hi = hex_nibble(chunk[0])?;
        let lo = hex_nibble(chunk[1])?;
        out[idx] = (hi << 4) | lo;
    }
    Some(out)
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        _ => None,
    }
}

fn hmac_sha256_hex(key: &[u8], payload: &[u8]) -> KnResult<String> {
    let mut mac = HmacSha256::new_from_slice(key)
        .map_err(|e| KnError::Internal(format!("HMAC 初始化失败：{e}")))?;
    mac.update(payload);
    Ok(to_hex(&mac.finalize().into_bytes()))
}

/// 配对响应设备证明（与 PC `deviceProof` 逐字节一致）。
pub fn device_proof(passphrase: &str, challenge: &str, device_id: &str) -> KnResult<String> {
    let payload = serde_json::to_string(&["kasaneri-device-v1", challenge, device_id])
        .map_err(|e| KnError::Serialization(e.to_string()))?;
    hmac_sha256_hex(passphrase.as_bytes(), payload.as_bytes())
}

/// 兼容 v1 同步请求签名（与 PC `syncToken` 逐字节一致）。
pub fn sync_token_v1(passphrase: &str, method: &str, path: &str, body: &str) -> KnResult<String> {
    let key = Sha256::digest(format!("ir-sync-v1:{passphrase}").as_bytes());
    let msg = format!("{method} {path} {body}");
    hmac_sha256_hex(&key, msg.as_bytes())
}

/// v2 同步请求签名（与 PC `requestToken` 逐字节一致）。
pub fn request_token_v2(
    passphrase: &str,
    method: &str,
    path: &str,
    body: &str,
    timestamp: &str,
    nonce: &str,
) -> KnResult<String> {
    let key = Sha256::digest(format!("ir-sync-v2:{passphrase}").as_bytes());
    let payload = serde_json::to_string(&[method, path, body, timestamp, nonce])
        .map_err(|e| KnError::Serialization(e.to_string()))?;
    hmac_sha256_hex(&key, payload.as_bytes())
}

/// 生成标准 v2 签名请求头。
pub fn signed_sync_headers(
    passphrase: &str,
    method: &str,
    path: &str,
    body: &str,
    now_ms: i64,
    explicit_nonce: Option<&str>,
) -> KnResult<SignedSyncHeaders> {
    let time = now_ms.to_string();
    let nonce = explicit_nonce
        .map(str::to_string)
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let token = request_token_v2(passphrase, method, path, body, &time, &nonce)?;
    Ok(SignedSyncHeaders {
        protocol: "2".to_string(),
        time,
        nonce,
        token,
    })
}

/// 常量时间 64 位小写 hex 摘要比对。
pub fn matches_hex_token(candidate: Option<&str>, expected: &str) -> bool {
    let Some(raw) = candidate else {
        return false;
    };
    let (Some(a), Some(b)) = (from_hex_32(raw), from_hex_32(expected)) else {
        return false;
    };
    bool::from(a.ct_eq(&b))
}

fn is_valid_timestamp(ts: &str) -> bool {
    !ts.is_empty() && ts.len() <= 16 && ts.bytes().all(|b| b.is_ascii_digit())
}

fn is_valid_nonce(nonce: &str) -> bool {
    nonce.len() == 36
        && nonce
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'-'))
}

#[derive(Default)]
pub struct NonceReplayCache {
    seen: Mutex<HashMap<String, i64>>,
}

impl NonceReplayCache {
    pub fn global() -> &'static Self {
        static CACHE: OnceLock<NonceReplayCache> = OnceLock::new();
        CACHE.get_or_init(Self::default)
    }

    pub fn remember(&self, nonce: &str, sent_at: i64, now_ms: i64) -> KnResult<bool> {
        let mut guard = self
            .seen
            .lock()
            .map_err(|_| KnError::Internal("Nonce 缓存锁已损坏".to_string()))?;
        let cutoff = now_ms - SYNC_CLOCK_TOLERANCE_MS - 10_000;
        if guard.len() > 2048 {
            guard.retain(|_, ts| *ts >= cutoff);
        }
        if guard.contains_key(nonce) {
            return Ok(false);
        }
        guard.insert(nonce.to_string(), sent_at);
        Ok(true)
    }

    pub fn clear(&self) {
        if let Ok(mut guard) = self.seen.lock() {
            guard.clear();
        }
    }
}

/// 校验入站同步请求（返回 0=通过，401=认证失败，408=时钟偏差超 2 分钟，409=Nonce 重放）。
pub fn verify_sync_request(
    input: &VerifySyncRequestInput,
    cache: Option<&NonceReplayCache>,
) -> KnResult<u16> {
    let Some(protocol) = input.protocol.as_deref() else {
        if input.passphrase.is_empty() {
            return Ok(0);
        }
        let expected = sync_token_v1(&input.passphrase, &input.method, &input.path, &input.body)?;
        return Ok(if matches_hex_token(input.token.as_deref(), &expected) {
            0
        } else {
            401
        });
    };
    if protocol != "2" {
        return Ok(401);
    }
    let Some(ts) = input.time.as_deref() else {
        return Ok(401);
    };
    let Some(nonce) = input.nonce.as_deref() else {
        return Ok(401);
    };
    if !is_valid_timestamp(ts) || !is_valid_nonce(nonce) {
        return Ok(401);
    }
    let expected = request_token_v2(
        &input.passphrase,
        &input.method,
        &input.path,
        &input.body,
        ts,
        nonce,
    )?;
    if !matches_hex_token(input.token.as_deref(), &expected) {
        return Ok(401);
    }
    let Ok(sent_at) = ts.parse::<i64>() else {
        return Ok(408);
    };
    if (input.now_ms - sent_at).abs() > SYNC_CLOCK_TOLERANCE_MS {
        return Ok(408);
    }
    let guard = cache.unwrap_or_else(|| NonceReplayCache::global());
    Ok(if guard.remember(nonce, sent_at, input.now_ms)? {
        0
    } else {
        409
    })
}

/// 校验对端握手能力、版本、优先度刻度与时钟偏差（对齐桌面与安卓 SyncProtocol.checkPeer）。
pub fn check_peer_handshake(
    peer: &PeerHandshakeInput,
    expected_version: &str,
    local_device_id: &str,
    now_ms: i64,
) -> KnResult<()> {
    let app_ok = peer.app.as_deref() == Some("leafloop");
    let ver_ok = peer.version.as_deref() == Some(expected_version);
    let scale_ok = peer.priority_scale.as_deref() == Some(PRIORITY_SCALE_ASCENDING);
    let remote = peer.device_id.as_deref().unwrap_or("").trim();
    if !app_ok || !ver_ok || !scale_ok || remote.is_empty() || remote == local_device_id {
        return Err(KnError::InvalidInput(
            "对端身份、版本或优先度声明不一致。".to_string(),
        ));
    }
    let caps_ok = peer.content_versions == Some(1)
        && peer.study_changes == Some(1)
        && peer.event_receipts == Some(1)
        && peer.discard_receipts == Some(1);
    if !caps_ok {
        return Err(KnError::InvalidInput(
            "对端未提供完整的内容和事件回执能力。".to_string(),
        ));
    }
    let Some(clock) = peer.now_ms else {
        return Err(KnError::InvalidInput(
            "对端时间无效或时钟相差超过两分钟，请校准后重试。".to_string(),
        ));
    };
    if (clock - now_ms).abs() > SYNC_CLOCK_TOLERANCE_MS {
        return Err(KnError::InvalidInput(
            "对端时间无效或时钟相差超过两分钟，请校准后重试。".to_string(),
        ));
    }
    Ok(())
}
