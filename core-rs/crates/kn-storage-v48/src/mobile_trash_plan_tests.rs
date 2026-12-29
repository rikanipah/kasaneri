//! 回收站纯计划单元测试。
use crate::mobile_trash_plan::*;
use kn_kernel::{KnError, KnResult};
use serde_json::{json, Value};

type TR<T> = Result<T, Box<dyn std::error::Error>>;

const ISO: &str = "2024-01-01T00:00:00.000Z";

fn node(id: &str, parent: Option<&str>, kind: &str, title: &str) -> NodeState {
    NodeState {
        id: id.to_owned(),
        parent_id: parent.map(str::to_owned),
        kind: kind.to_owned(),
        title: title.to_owned(),
        deleted_at: None,
        folder_id: None,
        position: 0,
        held: false,
    }
}

fn live_at(id: &str, parent: Option<&str>, kind: &str, title: &str, pos: i64) -> NodeState {
    let mut value = node(id, parent, kind, title);
    value.position = pos;
    value
}

fn deleted(id: &str, parent: Option<&str>, kind: &str, title: &str, at: &str) -> NodeState {
    let mut value = node(id, parent, kind, title);
    value.deleted_at = Some(at.to_owned());
    value
}

fn trash(id: &str, parent: Option<&str>, deleted_at: i64) -> TrashRow {
    TrashRow {
        node_id: id.to_owned(),
        deleted_at,
        parent_id: parent.map(str::to_owned),
        restored_at: None,
        purged_at: None,
    }
}

fn setting(key: &str, value: Value) -> SettingEntry {
    SettingEntry {
        key: key.to_owned(),
        value,
    }
}

fn marker(id: &str, root_id: &str, stamp: i64) -> SettingEntry {
    setting(
        &clear_batch_key(id),
        json!({"rootId": root_id, "stamp": stamp}),
    )
}

fn queue(id: &str, review: Option<i64>, reading: Option<i64>) -> DeletedQueue {
    DeletedQueue {
        node_id: id.to_owned(),
        review_enabled: review,
        reading_enabled: reading,
    }
}

fn err<T: std::fmt::Debug>(result: KnResult<T>) -> String {
    match result {
        Err(KnError::InvalidInput(message)) => message,
        other => format!("非预期结果：{other:?}"),
    }
}

fn base_input(nodes: Vec<NodeState>, trash: Vec<TrashRow>) -> RestoreBranchInput {
    RestoreBranchInput {
        id: String::new(),
        now: 1_000,
        now_iso: ISO.to_owned(),
        nodes,
        trash,
        settings: Vec::new(),
        deleted_queues: Vec::new(),
        guard: None,
        new_folder_id: None,
    }
}

fn default_todo() -> NodeState {
    live_at(
        DEFAULT_TODO_FOLDER,
        None,
        "folder",
        DEFAULT_FOLDER_TITLE,
        DEFAULT_FOLDER_POSITION,
    )
}

#[path = "mobile_trash_plan/tests_clear.rs"]
mod tests_clear;
#[path = "mobile_trash_plan/tests_delete.rs"]
mod tests_delete;
#[path = "mobile_trash_plan/tests_promotion.rs"]
mod tests_promotion;
#[path = "mobile_trash_plan/tests_restore.rs"]
mod tests_restore;
