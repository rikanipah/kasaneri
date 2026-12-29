//! 挂载端内容同步应用执行：把内容日志的待应用节点、冲突列表与冲突裁决接到挂载库连接上，
//! 复用共享 Rust 纯计划，对齐桌面 `applyPendingContentNodes` / `listConflicts` / `choose`。
//!
//! 能力边界：节点写入、结构归属、排程开关、待办起点与优先度调整在事务内落盘；
//! 改型过渡（kindTransition）与阅读点移动/编辑（planReadingPointMove / planPointEdit）
//! 复用共享 Rust 纯计划实现，锚点重映射复用共享 Rust 锚点/阅读点重算逻辑，
//! 对齐桌面 `writeSyncedNode` → `remapChildAnchors`；其余无法等价的写入以 `degraded` 字段如实上报。
use crate::connection::{format_iso_utc, map_sql_err};
use crate::mobile_conflict_decision_read::{js_json_value, js_to_number, js_truthy};
use crate::mobile_content_store::{decode_version_row, js_trim, StoredVersionRow};
use crate::mobile_content_write::{js_safe_integer, number_json};
use crate::mobile_content_write_capture::{stored_value, VersionHash};
use crate::mobile_sync_apply::checks::{get_setting_json, set_setting_value};
use kn_kernel::{KnError, KnResult};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};

#[path = "mobile_content_apply_exec_anchors.rs"]
mod anchors;
#[path = "mobile_content_apply_exec_apply.rs"]
mod apply;
#[path = "mobile_content_apply_exec_capture.rs"]
mod capture;
#[path = "mobile_content_apply_exec_common.rs"]
mod common;
#[path = "mobile_content_apply_exec_document.rs"]
mod document;
#[path = "mobile_content_apply_exec_node.rs"]
mod node;
#[path = "mobile_content_apply_exec_points.rs"]
mod points;
#[path = "mobile_content_apply_exec_queue.rs"]
mod queue;
#[path = "mobile_content_apply_exec_transition.rs"]
mod transition;
#[path = "mobile_content_apply_exec_write.rs"]
mod write;

pub(crate) use anchors::*;
pub(crate) use apply::*;
pub(crate) use capture::*;
pub(crate) use common::*;
pub(crate) use document::*;
pub(crate) use node::*;
pub(crate) use points::*;
pub(crate) use queue::*;
pub(crate) use transition::*;
pub(crate) use write::*;
#[cfg(test)]
#[path = "mobile_content_apply_exec_tests.rs"]
mod tests;
