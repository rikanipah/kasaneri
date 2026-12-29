//! L4 安卓 JNI 同步协议、冲突裁决与 `.kn` 备份包单入口 dispatch（零业务逻辑，全入口 catch_unwind）。
use jni::objects::{JClass, JString};
use jni::sys::jstring;
use jni::JNIEnv;
use kn_facade::sync::{self, DeviceGap, DeviceGapReceipt};
use kn_kernel::{
    AcceptedForceTarget, EventIndexBucket, ForceAdoptConfirmation, ForceCandidateEntry, KnError,
    KnResult, LanPeerBeacon, PeerHandshakeInput, SettingSyncEntry, ThreeWayMergeRequest,
    VerifySyncRequestInput,
};
use serde::Deserialize;
use serde_json::Value;

use crate::{read_jstring, run_json_bridge};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncCall {
    op: String,
    #[serde(default)]
    args: Value,
}

fn parse<T: for<'de> Deserialize<'de>>(val: &Value) -> KnResult<T> {
    serde_json::from_value(val.clone()).map_err(|e| KnError::Serialization(e.to_string()))
}

fn to_val<T: serde::Serialize>(v: T) -> KnResult<Value> {
    serde_json::to_value(v).map_err(|e| KnError::Serialization(e.to_string()))
}

fn str_arg<'a>(args: &'a Value, key: &str) -> KnResult<&'a str> {
    args.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| KnError::InvalidInput(format!("缺少参数 {key}")))
}

fn dispatch_sync(call: SyncCall) -> KnResult<Value> {
    match call.op.as_str() {
        "deviceProof" => to_val(sync::device_proof(
            str_arg(&call.args, "passphrase")?,
            str_arg(&call.args, "challenge")?,
            str_arg(&call.args, "deviceId")?,
        )?),
        "syncTokenV1" => to_val(sync::sync_token_v1(
            str_arg(&call.args, "passphrase")?,
            str_arg(&call.args, "method")?,
            str_arg(&call.args, "path")?,
            call.args.get("body").and_then(Value::as_str).unwrap_or(""),
        )?),
        "requestTokenV2" => to_val(sync::request_token_v2(
            str_arg(&call.args, "passphrase")?,
            str_arg(&call.args, "method")?,
            str_arg(&call.args, "path")?,
            call.args.get("body").and_then(Value::as_str).unwrap_or(""),
            str_arg(&call.args, "timestamp")?,
            str_arg(&call.args, "nonce")?,
        )?),
        "signedHeaders" => to_val(sync::signed_headers(
            str_arg(&call.args, "passphrase")?,
            str_arg(&call.args, "method")?,
            str_arg(&call.args, "path")?,
            call.args.get("body").and_then(Value::as_str).unwrap_or(""),
            call.args.get("nowMs").and_then(Value::as_i64).unwrap_or(0),
            call.args.get("nonce").and_then(Value::as_str),
        )?),
        "verifyRequest" => {
            let req: VerifySyncRequestInput = parse(&call.args)?;
            to_val(sync::verify_request(&req)?)
        }
        "checkPeer" => {
            let peer: PeerHandshakeInput = parse(
                call.args
                    .get("peer")
                    .ok_or_else(|| KnError::InvalidInput("缺少 peer".to_string()))?,
            )?;
            sync::check_peer(
                &peer,
                str_arg(&call.args, "expectedVersion")?,
                str_arg(&call.args, "localDeviceId")?,
                call.args.get("nowMs").and_then(Value::as_i64).unwrap_or(0),
            )?;
            to_val(true)
        }
        "eventIdsDigest" => {
            let ids: Vec<String> = parse(
                call.args
                    .get("ids")
                    .ok_or_else(|| KnError::InvalidInput("缺少 ids".to_string()))?,
            )?;
            to_val(sync::digest_event_ids(&ids)?)
        }
        "eventBuckets" => {
            let ids: Vec<String> = parse(
                call.args
                    .get("ids")
                    .ok_or_else(|| KnError::InvalidInput("缺少 ids".to_string()))?,
            )?;
            to_val(sync::bucket_event_ids(&ids)?)
        }
        "diffBuckets" => {
            let local: Vec<EventIndexBucket> = parse(
                call.args
                    .get("local")
                    .ok_or_else(|| KnError::InvalidInput("缺少 local".to_string()))?,
            )?;
            let remote: Vec<EventIndexBucket> = parse(
                call.args
                    .get("remote")
                    .ok_or_else(|| KnError::InvalidInput("缺少 remote".to_string()))?,
            )?;
            to_val(sync::diff_buckets(&local, &remote))
        }
        "eventDiff" => {
            let local: Vec<String> = parse(
                call.args
                    .get("localIds")
                    .ok_or_else(|| KnError::InvalidInput("缺少 localIds".to_string()))?,
            )?;
            let remote: Vec<String> = parse(
                call.args
                    .get("remoteIds")
                    .ok_or_else(|| KnError::InvalidInput("缺少 remoteIds".to_string()))?,
            )?;
            to_val(sync::diff_events(&local, &remote)?)
        }
        "mergeContent" => {
            let req: ThreeWayMergeRequest = parse(&call.args)?;
            to_val(sync::merge_content(&req))
        }
        "mergeSetting" => {
            let local: Option<SettingSyncEntry> = match call.args.get("local") {
                Some(v) if !v.is_null() => Some(parse(v)?),
                _ => None,
            };
            let remote: SettingSyncEntry = parse(
                call.args
                    .get("remote")
                    .ok_or_else(|| KnError::InvalidInput("缺少 remote".to_string()))?,
            )?;
            to_val(sync::merge_setting(local.as_ref(), &remote))
        }
        "raceAddresses" => {
            let addrs: Vec<String> = parse(
                call.args
                    .get("addresses")
                    .ok_or_else(|| KnError::InvalidInput("缺少 addresses".to_string()))?,
            )?;
            to_val(sync::race_addresses(
                &addrs,
                call.args.get("staggerMs").and_then(Value::as_u64),
                call.args.get("probeMs").and_then(Value::as_u64),
                call.args.get("budgetMs").and_then(Value::as_u64),
            ))
        }
        "encodeLanBeacon" => {
            let beacon: LanPeerBeacon = parse(&call.args)?;
            to_val(sync::encode_beacon(&beacon)?)
        }
        "decodeLanBeacon" => to_val(sync::decode_beacon(str_arg(&call.args, "payload")?)?),
        "autoDelayMs" => to_val(sync::auto_sync_delay_ms(
            call.args
                .get("consecutiveFailures")
                .and_then(Value::as_u64)
                .unwrap_or(0) as u32,
            call.args
                .get("hasLocalDirty")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        )),
        "packBackup" => to_val(sync::pack_backup(
            str_arg(&call.args, "sourceDir")?,
            str_arg(&call.args, "destKnPath")?,
            call.args
                .get("libraryName")
                .and_then(Value::as_str)
                .unwrap_or("Kasaneri"),
        )?),
        "inspectPackage" => to_val(sync::inspect_package(str_arg(&call.args, "knPath")?)?),
        "importPackage" => to_val(sync::import_package(
            str_arg(&call.args, "knPath")?,
            str_arg(&call.args, "targetDir")?,
        )?),
        "retentionPlan" => {
            let names: Vec<String> = parse(
                call.args
                    .get("names")
                    .ok_or_else(|| KnError::InvalidInput("缺少 names".to_string()))?,
            )?;
            to_val(sync::retention_plan(
                &names,
                str_arg(&call.args, "currentName")?,
                call.args
                    .get("retentionDays")
                    .and_then(Value::as_i64)
                    .unwrap_or(0),
                call.args
                    .get("keepLast")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as usize,
            ))
        }
        "groupForceCandidates" => {
            let entries: Vec<ForceCandidateEntry> = parse(
                call.args
                    .get("entries")
                    .ok_or_else(|| KnError::InvalidInput("缺少 entries".to_string()))?,
            )?;
            to_val(sync::group_force_candidates(&entries)?)
        }
        "validateForceConfirmation" => {
            let confirmation: ForceAdoptConfirmation = parse(
                call.args
                    .get("confirmation")
                    .ok_or_else(|| KnError::InvalidInput("缺少 confirmation".to_string()))?,
            )?;
            let accepted: Vec<AcceptedForceTarget> = parse(
                call.args
                    .get("accepted")
                    .ok_or_else(|| KnError::InvalidInput("缺少 accepted".to_string()))?,
            )?;
            to_val(sync::validate_force_confirmation(&confirmation, &accepted))
        }
        "gapCounts" => {
            let devices: Vec<DeviceGap> = parse(
                call.args
                    .get("devices")
                    .ok_or_else(|| KnError::InvalidInput("缺少 devices".to_string()))?,
            )?;
            to_val(sync::summarize_gap(&devices))
        }
        "summarizeGap" => {
            let local: Vec<String> = parse(
                call.args
                    .get("localIds")
                    .ok_or_else(|| KnError::InvalidInput("缺少 localIds".to_string()))?,
            )?;
            let receipts: Vec<DeviceGapReceipt> = parse(
                call.args
                    .get("receipts")
                    .ok_or_else(|| KnError::InvalidInput("缺少 receipts".to_string()))?,
            )?;
            to_val(sync::summarize_gap_all(
                str_arg(&call.args, "sharedId")?,
                str_arg(&call.args, "localIndexId")?,
                &local,
                &receipts,
            ))
        }
        "mergeGapReceipt" => {
            let existing: Option<DeviceGapReceipt> = match call.args.get("existing") {
                Some(v) if !v.is_null() => Some(parse(v)?),
                _ => None,
            };
            let incoming: DeviceGapReceipt = parse(
                call.args
                    .get("incoming")
                    .ok_or_else(|| KnError::InvalidInput("缺少 incoming".to_string()))?,
            )?;
            to_val(sync::merge_gap_receipt(existing.as_ref(), &incoming))
        }
        "gapDiff" => {
            let local: Vec<String> = parse(
                call.args
                    .get("localIds")
                    .ok_or_else(|| KnError::InvalidInput("缺少 localIds".to_string()))?,
            )?;
            let remote: Vec<String> = parse(
                call.args
                    .get("remoteIds")
                    .ok_or_else(|| KnError::InvalidInput("缺少 remoteIds".to_string()))?,
            )?;
            to_val(sync::diff_gap(
                str_arg(&call.args, "localIndexId")?,
                str_arg(&call.args, "remoteIndexId")?,
                &local,
                &remote,
            ))
        }
        other => Err(KnError::InvalidInput(format!("未知同步操作：{other}"))),
    }
}

#[no_mangle]
pub extern "system" fn Java_com_incremental_reading_CoreNative_syncCallJson(
    mut env: JNIEnv,
    _class: JClass,
    input_json: JString,
) -> jstring {
    run_json_bridge(&mut env, |e| {
        let raw = read_jstring(e, &input_json)?;
        let call: SyncCall =
            serde_json::from_str(&raw).map_err(|err| KnError::Serialization(err.to_string()))?;
        dispatch_sync(call)
    })
}
