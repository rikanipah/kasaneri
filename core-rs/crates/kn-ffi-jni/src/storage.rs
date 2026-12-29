//! L4 安卓 JNI Schema 48 存储胶水层：统一 JSON 封包与单入口 dispatch，避免 JNI 符号膨胀。
use jni::objects::{JClass, JString};
use jni::sys::{jlong, jstring};

use jni::JNIEnv;
use kn_facade::storage;
use kn_kernel::{
    BrowseRequest, CardCreateRequest, CardSaveRequest, KnError, KnResult, RescheduleItemUpdate,
    ReviewGradeCommitRequest, TodoGradeCommitRequest, TreeChildrenRequest, UndoReviewGradeRequest,
    UndoTodoGradeRequest, ZoneKind,
};
use serde::Deserialize;
use serde_json::Value;

use crate::{read_jstring, run_json_bridge};

// 仅供原生宿主调用，WebView 通用指令不接收旧库文件路径。
#[no_mangle]
pub extern "system" fn Java_com_incremental_reading_CoreNative_previewAndroidSnapshot(
    mut env: JNIEnv,
    _class: JClass,
    handle: jlong,
    path: JString,
) -> jstring {
    run_json_bridge(&mut env, |e| {
        let path = read_jstring(e, &path)?;
        storage::preview_android_snapshot(handle as u64, &path)
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StorageCall {
    op: String,
    handle: Option<u64>,
    #[serde(default)]
    args: Value,
}

fn req_handle(call: &StorageCall) -> KnResult<u64> {
    call.handle
        .ok_or_else(|| KnError::InvalidInput("缺少存储句柄 handle".to_string()))
}

fn parse_args<T: for<'de> Deserialize<'de>>(val: &Value) -> KnResult<T> {
    serde_json::from_value(val.clone()).map_err(|e| KnError::Serialization(e.to_string()))
}

fn to_val<T: serde::Serialize>(v: T) -> KnResult<Value> {
    serde_json::to_value(v).map_err(|e| KnError::Serialization(e.to_string()))
}

fn dispatch_storage(call: StorageCall) -> KnResult<Value> {
    match call.op.as_str() {
        op if op.starts_with("mobile") => storage::mobile(req_handle(&call)?, op, call.args),
        "openPcTransfer" => {
            let dir = call
                .args
                .get("dataDir")
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
                .ok_or_else(|| KnError::InvalidInput("缺少 PC 资料库目录".into()))?;
            to_val(storage::open_pc_transfer(dir)?)
        }
        "open" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Req {
                data_dir: String,
                #[serde(default = "default_true")]
                init_if_empty: bool,
            }
            let r: Req = parse_args(&call.args)?;
            to_val(storage::open_library(&r.data_dir, r.init_if_empty)?)
        }
        "close" => to_val(storage::close_library(req_handle(&call)?)?),
        "inconsistentHistory" => {
            let dir = call
                .args
                .get("dataDir")
                .and_then(Value::as_str)
                .ok_or_else(|| KnError::InvalidInput("缺少 dataDir".to_string()))?;
            to_val(storage::inconsistent_history(dir)?)
        }
        "info" => to_val(storage::info(req_handle(&call)?)?),
        "assertInvariants" => to_val(storage::assert_invariants(req_handle(&call)?)?),
        "auditPlans" => to_val(storage::audit_plans(req_handle(&call)?)?),
        "ftsFlush" => {
            let limit = call
                .args
                .get("limit")
                .and_then(Value::as_u64)
                .map(|v| v as u32);
            to_val(storage::fts_flush(req_handle(&call)?, limit)?)
        }
        "treeOutline" => {
            let zone = match call
                .args
                .get("zone")
                .and_then(Value::as_str)
                .unwrap_or("todo")
            {
                "review" => ZoneKind::Review,
                "system" => ZoneKind::System,
                _ => ZoneKind::Todo,
            };
            let now_ms = call.args.get("nowMs").and_then(Value::as_i64).unwrap_or(0);
            to_val(storage::outline(req_handle(&call)?, zone, now_ms)?)
        }
        "treeChildren" => {
            let r: TreeChildrenRequest = parse_args(&call.args)?;
            to_val(storage::children(req_handle(&call)?, &r)?)
        }
        "cardGet" => {
            let id = call
                .args
                .get("id")
                .and_then(Value::as_str)
                .ok_or_else(|| KnError::InvalidInput("缺少 id".to_string()))?;
            to_val(storage::get_card(req_handle(&call)?, id)?)
        }
        "cardSave" => {
            let r: CardSaveRequest = parse_args(&call.args)?;
            to_val(storage::save_card(req_handle(&call)?, &r)?)
        }
        "cardCreate" => {
            let r: CardCreateRequest = parse_args(&call.args)?;
            to_val(storage::create_card(req_handle(&call)?, &r)?)
        }
        "browse" => {
            let r: BrowseRequest = parse_args(&call.args)?;
            to_val(storage::browse(req_handle(&call)?, &r)?)
        }
        "reviewQueueHead" => {
            let deck = call.args.get("deckId").and_then(Value::as_str);
            let now = call.args.get("nowMs").and_then(Value::as_i64).unwrap_or(0);
            let lim = call.args.get("limit").and_then(Value::as_u64).unwrap_or(50) as u32;
            to_val(storage::review_queue(req_handle(&call)?, deck, now, lim)?)
        }
        "todoQueueHead" => {
            let folder = call.args.get("folderId").and_then(Value::as_str);
            let now = call.args.get("nowMs").and_then(Value::as_i64).unwrap_or(0);
            let lim = call.args.get("limit").and_then(Value::as_u64).unwrap_or(50) as u32;
            to_val(storage::todo_queue(req_handle(&call)?, folder, now, lim)?)
        }
        "commitReview" => {
            let r: ReviewGradeCommitRequest = parse_args(&call.args)?;
            storage::commit_review(req_handle(&call)?, &r)?;
            to_val(true)
        }
        "undoReview" => {
            let r: UndoReviewGradeRequest = parse_args(&call.args)?;
            to_val(storage::undo_review(req_handle(&call)?, &r)?)
        }
        "commitTodo" => {
            let r: TodoGradeCommitRequest = parse_args(&call.args)?;
            storage::commit_todo(req_handle(&call)?, &r)?;
            to_val(true)
        }
        "undoTodo" => {
            let r: UndoTodoGradeRequest = parse_args(&call.args)?;
            to_val(storage::undo_todo(req_handle(&call)?, &r)?)
        }
        "trainingCursor" => {
            let deck = call.args.get("deckId").and_then(Value::as_str);
            let since = call
                .args
                .get("sinceMs")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            let after = call
                .args
                .get("afterRowid")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            let lim = call
                .args
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(500) as u32;
            to_val(storage::training_cursor(
                req_handle(&call)?,
                deck,
                since,
                after,
                lim,
            )?)
        }
        "rescheduleBatch" => {
            let updates: Vec<RescheduleItemUpdate> = parse_args(&call.args)?;
            to_val(storage::reschedule_batch(req_handle(&call)?, &updates)?)
        }
        "graphNeighborhood" => {
            let focus = call.args.get("focusId").and_then(Value::as_str);
            let hops = call.args.get("hops").and_then(Value::as_u64).unwrap_or(2) as u32;
            let max_n = call
                .args
                .get("maxNodes")
                .and_then(Value::as_u64)
                .unwrap_or(200) as u32;
            let max_e = call
                .args
                .get("maxEdges")
                .and_then(Value::as_u64)
                .unwrap_or(500) as u32;
            to_val(storage::graph(
                req_handle(&call)?,
                focus,
                hops,
                max_n,
                max_e,
            )?)
        }
        "promoteAndroidSnapshot" => {
            let legacy = call.args.get("legacyDbPath").and_then(Value::as_str);
            let generation = call.args.get("restoreGeneration").and_then(Value::as_str);
            storage::promote_android_snapshot(req_handle(&call)?, legacy, generation)?;
            to_val(serde_json::json!({"promoted": true}))
        }
        "migrateLegacySnapshot" => {
            let snap = call
                .args
                .get("snapshotJson")
                .and_then(Value::as_str)
                .ok_or_else(|| KnError::InvalidInput("缺少 snapshotJson".to_string()))?;
            to_val(storage::migrate_legacy_snapshot(req_handle(&call)?, snap)?)
        }
        other => Err(KnError::InvalidInput(format!("未知存储指令：{other}"))),
    }
}

fn default_true() -> bool {
    true
}

#[no_mangle]
pub extern "system" fn Java_com_incremental_reading_CoreNative_storageCallJson(
    mut env: JNIEnv,
    _class: JClass,
    input_json: JString,
) -> jstring {
    run_json_bridge(&mut env, |e| {
        let raw = read_jstring(e, &input_json)?;
        let call: StorageCall =
            serde_json::from_str(&raw).map_err(|err| KnError::Serialization(err.to_string()))?;
        dispatch_storage(call)
    })
}
