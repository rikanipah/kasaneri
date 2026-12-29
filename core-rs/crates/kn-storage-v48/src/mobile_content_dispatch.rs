//! 挂载端 `mobileContent*` 操作分发：需要调用方提供共享内容版本哈希实现。
use super::call;
use kn_kernel::KnResult;
use rusqlite::Connection;
use serde_json::Value;

/// 挂载端内容同步日志操作：需要调用方提供共享内容版本哈希实现（`kn-sync` 的 `contentVersion`）。
pub fn call_with_version(
    db: &mut Connection,
    op: &str,
    args: Value,
    version_hash: fn(&Value) -> KnResult<Value>,
) -> KnResult<Value> {
    match op {
        "mobileContentIndexId" => crate::mobile_content_journal::index(db),
        "mobileContentList" => {
            let mut page = crate::mobile_content_journal::list(db, &args)?;
            if args.get("since").is_some() {
                page["indexId"] = Value::String(crate::mobile_content_journal::index_id(db)?);
            }
            Ok(page)
        }
        "mobileContentRead" => crate::mobile_content_journal::read(db, &args),
        "mobileContentMissing" => crate::mobile_content_journal::missing(db, &args),
        "mobileContentPeerSeq" => crate::mobile_content_journal::peer_seq(db, &args),
        "mobileContentPeerSeqSave" => crate::mobile_content_journal::save_peer_seq(db, &args),
        "mobileContentReceive" => crate::mobile_content_journal::receive(db, &args, version_hash),
        "mobileContentAck" => crate::mobile_content_journal::ack(db, &args),
        "mobileContentEnqueue" => crate::mobile_content_journal::enqueue(db),
        "mobileContentCaptureDirty" => {
            crate::mobile_content_journal::capture_dirty(db, &args, version_hash)
        }
        "mobileContentPrepareFull" => crate::mobile_content_journal::prepare_full(db, version_hash),
        "mobileContentGc" => crate::mobile_content_journal::gc(db, &args),
        "mobileContentApplyPending" => {
            crate::mobile_content_apply_exec::apply_pending(db, version_hash)
        }
        "mobileContentConflictsList" => {
            crate::mobile_content_apply_exec::conflicts_list(db, version_hash)
        }
        "mobileContentResolve" => {
            crate::mobile_content_apply_exec::resolve(db, &args, version_hash)
        }
        "mobileContentDeleteReceive" => {
            crate::mobile_content_deletion_exec::receive(db, &args, version_hash)
        }
        "mobileContentAssetRead" => crate::mobile_content_asset_store::read(db, &args),
        "mobileContentAssetResume" => crate::mobile_content_asset_store::resume(db, &args),
        "mobileContentAssetReceive" => crate::mobile_content_asset_store::receive(db, &args),
        "mobileContentAssetAbort" => crate::mobile_content_asset_store::abort(&args),
        "mobileContentPointsExport" => crate::mobile_content_points_exec::export(db, &args),
        "mobileContentPointsReceive" => crate::mobile_content_points_exec::receive(db, &args),
        _ => call(db, op, args),
    }
}
