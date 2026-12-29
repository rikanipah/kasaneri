//! 全局设置整套 43 键快照的纯校验、交换、冲突与原子裁决计划，不访问数据库。
//! 整套设置是一个裁决对象；兼容既有逐键增量快照包，仅限 FSRS-6。
pub(crate) const GLOBAL_KEY: &str = "globalSettings";

#[path = "mobile_setting_whole/common.rs"]
mod common;
#[path = "mobile_setting_whole/conflict.rs"]
mod conflict;
#[path = "mobile_setting_whole/receive.rs"]
mod receive;
#[path = "mobile_setting_whole/resolve.rs"]
mod resolve;
#[path = "mobile_setting_whole/validate.rs"]
mod validate;

pub(crate) use conflict::plan_reconcile;
pub(crate) use conflict::{reconcile_record, whole_conflict_entries};
pub(crate) use receive::plan_whole_receive;
pub(crate) use receive::receive_db;
pub(in crate::mobile_setting_sync) use resolve::plan_whole_resolve;

#[cfg(test)]
#[path = "mobile_setting_whole_tests.rs"]
mod tests;
