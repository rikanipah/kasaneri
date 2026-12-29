//! 多地址并发竞速（Happy Eyeballs）、局域网 UDP 发现信标编解码与自动同步退避调度。
use std::net::{SocketAddr, TcpStream, ToSocketAddrs, UdpSocket};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::thread;
use std::time::{Duration, Instant};

use kn_kernel::{AddressRaceResult, KnError, KnResult, LanPeerBeacon, PRIORITY_SCALE_ASCENDING};

pub const DEFAULT_STAGGER_MS: u64 = 150;
pub const DEFAULT_PROBE_MS: u64 = 3_000;
pub const DEFAULT_BUDGET_MS: u64 = 6_000;

fn parse_host_port(raw: &str) -> Option<String> {
    let stripped = raw
        .trim()
        .trim_start_matches("http://")
        .trim_start_matches("https://");
    let host_port = stripped.split('/').next().unwrap_or("").trim();
    if host_port.is_empty() {
        return None;
    }
    if host_port.contains(':') {
        Some(host_port.to_string())
    } else {
        Some(format!("{host_port}:38641"))
    }
}

/// Happy Eyeballs 多地址并发 TCP 可达性竞速（双端共享，谁先连通即刻返回）。
pub fn race_tcp_addresses(
    addresses: &[String],
    stagger_ms: Option<u64>,
    probe_ms: Option<u64>,
    budget_ms: Option<u64>,
) -> AddressRaceResult {
    let start = Instant::now();
    let attempted = addresses.len();
    if addresses.is_empty() {
        return AddressRaceResult {
            winner: None,
            elapsed_ms: 0,
            attempted: 0,
        };
    }
    let stagger = Duration::from_millis(stagger_ms.unwrap_or(DEFAULT_STAGGER_MS).min(2_000));
    let probe = Duration::from_millis(probe_ms.unwrap_or(DEFAULT_PROBE_MS).clamp(100, 15_000));
    let budget = Duration::from_millis(budget_ms.unwrap_or(DEFAULT_BUDGET_MS).clamp(200, 30_000));

    let done = Arc::new(AtomicBool::new(false));
    let (tx, rx) = mpsc::channel::<Option<String>>();

    for (idx, addr) in addresses.iter().enumerate() {
        let addr_owned = addr.clone();
        let tx_clone = tx.clone();
        let done_clone = Arc::clone(&done);
        let delay = stagger.saturating_mul(idx as u32);
        thread::spawn(move || {
            if !delay.is_zero() {
                thread::sleep(delay);
            }
            if done_clone.load(Ordering::Relaxed) {
                let _ = tx_clone.send(None);
                return;
            }
            let ok = parse_host_port(&addr_owned)
                .and_then(|hp| hp.to_socket_addrs().ok())
                .and_then(|mut it| it.next())
                .is_some_and(|sock: SocketAddr| TcpStream::connect_timeout(&sock, probe).is_ok());
            if ok {
                done_clone.store(true, Ordering::Relaxed);
                let _ = tx_clone.send(Some(addr_owned));
            } else {
                let _ = tx_clone.send(None);
            }
        });
    }
    drop(tx);

    let mut winner: Option<String> = None;
    let mut completed = 0usize;
    while completed < attempted {
        let Some(remaining) = budget.checked_sub(start.elapsed()) else {
            break;
        };
        match rx.recv_timeout(remaining) {
            Ok(Some(found)) => {
                winner = Some(found);
                done.store(true, Ordering::Relaxed);
                break;
            }
            Ok(None) => {
                completed += 1;
            }
            Err(_) => break,
        }
    }
    done.store(true, Ordering::Relaxed);

    AddressRaceResult {
        winner,
        elapsed_ms: start.elapsed().as_millis() as u64,
        attempted,
    }
}

/// 编码局域网 UDP 发现信标 JSON。
pub fn encode_lan_beacon(beacon: &LanPeerBeacon) -> KnResult<String> {
    if beacon.device_id.trim().is_empty() || beacon.port == 0 {
        return Err(KnError::InvalidInput(
            "局域网发现信标缺少有效设备 ID 或端口".to_string(),
        ));
    }
    serde_json::to_string(beacon).map_err(|e| KnError::Serialization(e.to_string()))
}

/// 解码并校验局域网 UDP 发现信标 JSON。
pub fn decode_lan_beacon(payload: &str) -> KnResult<LanPeerBeacon> {
    let beacon: LanPeerBeacon =
        serde_json::from_str(payload).map_err(|e| KnError::Serialization(e.to_string()))?;
    if beacon.device_id.trim().is_empty()
        || beacon.port == 0
        || beacon.priority_scale != PRIORITY_SCALE_ASCENDING
    {
        return Err(KnError::InvalidInput(
            "局域网发现信标格式或优先度刻度无效".to_string(),
        ));
    }
    Ok(beacon)
}

/// 向局域网广播地址发送单次 UDP 发现信标（失败安全返回错误，不抛 panic）。
pub fn broadcast_lan_beacon(port: u16, beacon: &LanPeerBeacon) -> KnResult<usize> {
    let body = encode_lan_beacon(beacon)?;
    let sock = UdpSocket::bind("0.0.0.0:0").map_err(|e| KnError::Io(e.to_string()))?;
    sock.set_broadcast(true)
        .map_err(|e| KnError::Io(e.to_string()))?;
    sock.send_to(body.as_bytes(), ("255.255.255.255", port))
        .map_err(|e| KnError::Io(e.to_string()))
}

/// 自动同步退避间隔计算（毫秒）：正常 30s，连续失败按指数退避封顶 10 分钟。
pub fn next_auto_sync_delay_ms(consecutive_failures: u32, has_local_dirty: bool) -> u64 {
    if consecutive_failures == 0 {
        return if has_local_dirty { 2_500 } else { 30_000 };
    }
    let shift = consecutive_failures.min(6);
    (5_000u64.saturating_mul(1u64 << shift)).min(600_000)
}

/// 桌面与移动端当前使用的 v1 UDP 公告。未启用隔离的历史调用仍可读取无类别公告。
pub fn parse_announcement(args: &serde_json::Value) -> KnResult<serde_json::Value> {
    use serde_json::{json, Value};
    let Some(raw) = args["raw"].as_str() else {
        return Ok(Value::Null);
    };
    let Ok(packet) = serde_json::from_str::<Value>(raw) else {
        return Ok(Value::Null);
    };
    if packet["app"] != "kasaneri"
        || packet["v"] != 1
        || !args["category"].is_null()
            && (!matches!(args["category"].as_str(), Some("test" | "formal"))
                || packet["appCategory"] != args["category"])
    {
        return Ok(Value::Null);
    }
    let Some(id) = packet["deviceId"]
        .as_str()
        .filter(|id| !id.trim().is_empty())
    else {
        return Ok(Value::Null);
    };
    let port = packet["port"]
        .as_u64()
        .or_else(|| packet["port"].as_str()?.parse().ok());
    let Some(port) = port.filter(|n| (1..=65535).contains(n)) else {
        return Ok(Value::Null);
    };
    let addresses: Vec<_> = packet["addresses"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|ip| {
            ip.parse::<std::net::Ipv4Addr>()
                .is_ok_and(|addr| addr.is_private())
        })
        .collect();
    let mut result = json!({"deviceId":id,"name":packet["name"].as_str().unwrap_or_default(),"port":port,"addresses":addresses});
    if packet["probe"] == true {
        result["probe"] = Value::Bool(true);
    }
    Ok(result)
}

/// 配对地址匹配：按桌面历史规则忽略协议/大小写/末尾斜杠，并兼容无端口与默认端口。
pub fn peer_address_recorded(args: &serde_json::Value) -> KnResult<serde_json::Value> {
    fn clean(raw: &str) -> String {
        let lowered = raw.trim().to_lowercase();
        let stripped = lowered
            .strip_prefix("https://")
            .or_else(|| lowered.strip_prefix("http://"))
            .unwrap_or(&lowered);
        stripped.trim_end_matches('/').to_string()
    }
    let default_port = args["defaultPort"].as_u64().unwrap_or(38641);
    let port = args["port"].as_u64().unwrap_or(default_port);
    let recorded = args["recorded"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str());
    let mut full = std::collections::HashSet::new();
    let mut bare = std::collections::HashSet::new();
    for raw in recorded {
        let value = clean(raw);
        if value.is_empty() {
            continue;
        }
        full.insert(value.clone());
        let has_port = value
            .rsplit_once(':')
            .is_some_and(|(_, p)| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()))
            && !value.ends_with(']');
        if !has_port {
            bare.insert(value.clone());
            full.insert(format!("{value}:{default_port}"));
        } else if let Some(host) = value.strip_suffix(&format!(":{default_port}")) {
            if !host.is_empty() && !host.starts_with("127.") {
                bare.insert(host.to_string());
            }
        }
    }
    let hit = args["candidates"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str())
        .any(|raw| {
            let cleaned = clean(raw);
            let ip = cleaned
                .rsplit_once(':')
                .filter(|(_, p)| p.chars().all(|c| c.is_ascii_digit()))
                .map(|(h, _)| h)
                .unwrap_or(&cleaned);
            !ip.is_empty() && (full.contains(&format!("{ip}:{port}")) || bare.contains(ip))
        });
    Ok(serde_json::Value::Bool(hit))
}

/// 同步对端列表归一化：最多 50 项，字符串视为地址，保留 paused=true，过滤空地址。
pub fn normalize_peers(args: &serde_json::Value) -> KnResult<serde_json::Value> {
    use serde_json::{json, Value};
    let Some(items) = args["input"].as_array() else {
        return Ok(json!([]));
    };
    let text = |value: &Value| -> String {
        match value {
            Value::String(s) => s.clone(),
            Value::Number(n) => n.to_string(),
            Value::Bool(b) => b.to_string(),
            _ => String::new(),
        }
    };
    let peers = items
        .iter()
        .take(50)
        .filter_map(|item| match item {
            Value::String(address) => {
                (!address.is_empty()).then(|| json!({"name": address, "address": address}))
            }
            Value::Object(peer) => {
                let address = text(&peer["address"]);
                if address.is_empty() {
                    return None;
                }
                let name_value = peer.get("name").cloned().unwrap_or(Value::Null);
                let name = if text(&name_value).is_empty() {
                    address.clone()
                } else {
                    text(&name_value)
                };
                let mut out = json!({"name": name, "address": address});
                if peer.get("paused") == Some(&Value::Bool(true)) {
                    out["paused"] = Value::Bool(true);
                }
                Some(out)
            }
            _ => None,
        })
        .collect::<Vec<_>>();
    Ok(Value::Array(peers))
}

#[cfg(test)]
mod announcement_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn announcement_requires_matching_category_before_returning_addresses() -> KnResult<()> {
        let packet = json!({"app":"kasaneri","v":1,"deviceId":"device","port":38641,"appCategory":"test",
            "addresses":["10.0.0.1","172.31.1.2","192.168.2.1","8.8.8.8","127.0.0.1",2],"probe":true});
        let mut request = json!({"raw":packet.to_string(),"category":"test"});
        let peer = parse_announcement(&request)?;
        assert_eq!(
            peer["addresses"],
            json!(["10.0.0.1", "172.31.1.2", "192.168.2.1"])
        );
        assert_eq!(peer["probe"], true);
        request["category"] = json!("formal");
        assert!(parse_announcement(&request)?.is_null());
        Ok(())
    }
    #[test]
    fn peer_address_matching_normalizes_scheme_case_port_and_default() -> KnResult<()> {
        let hit = serde_json::json!({"recorded":["HTTP://Example.COM:38641/"],"candidates":["example.com"],"port":38641,"defaultPort":38641});
        assert_eq!(peer_address_recorded(&hit)?, serde_json::json!(true));
        let miss = serde_json::json!({"recorded":["192.168.1.5:38641"],"candidates":["192.168.1.6"],"port":38643,"defaultPort":38643});
        assert_eq!(peer_address_recorded(&miss)?, serde_json::json!(false));
        let custom = serde_json::json!({"recorded":["192.168.1.5"],"candidates":["192.168.1.5:38643"],"port":38643,"defaultPort":38643});
        assert_eq!(peer_address_recorded(&custom)?, serde_json::json!(true));
        Ok(())
    }
    #[test]
    fn normalize_peers_strings_objects_paused_and_limit() -> KnResult<()> {
        let input = serde_json::json!({"input":[ "one", {"name":"","address":"two"}, {"name":"three","address":"","paused":true}, {"name":"four","address":"four","paused":true}, null, 4 ]});
        assert_eq!(
            normalize_peers(&input)?,
            serde_json::json!([{"name":"one","address":"one"},{"name":"two","address":"two"},{"name":"four","address":"four","paused":true}])
        );
        let long =
            serde_json::json!({"input":(0..60).map(|i| format!("p{i}")).collect::<Vec<_>>()});
        assert_eq!(normalize_peers(&long)?.as_array().map(Vec::len), Some(50));
        assert_eq!(
            normalize_peers(&serde_json::json!({"input":"bad"}))?,
            serde_json::json!([])
        );
        Ok(())
    }
}
