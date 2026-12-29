//! 牌组设置同步：纯计划与挂载库入口，与桌面 DeckSettingsSync 行为及令牌格式逐字节一致。
#[path = "mobile_deck_sync_apply.rs"]
mod apply;
#[path = "mobile_deck_sync_plan.rs"]
mod plan;
#[path = "mobile_deck_sync_receive.rs"]
mod receive;
#[path = "mobile_deck_sync_rules.rs"]
mod rules;
#[cfg(test)]
#[path = "mobile_deck_sync_tests.rs"]
mod tests;
#[path = "mobile_deck_sync_token.rs"]
mod token;

pub(crate) use apply::{sync_export, sync_list, sync_receive, sync_resolve};
use kn_kernel::KnResult;
use serde_json::Value;

/// 牌组设置同步计划统一分发：供桌面领域入口按 op 调用，未命中返回 None。
pub fn plan_deck_sync_op(op: &str, args: &Value) -> Option<KnResult<Value>> {
    match op {
        "planDeckSyncExport" => Some(plan_deck_sync_export(args)),
        "planDeckSyncReceive" => Some(plan_deck_sync_receive(args)),
        "planDeckSyncList" => Some(plan_deck_sync_list(args)),
        "planDeckSyncResolve" => Some(plan_deck_sync_resolve(args)),
        "planDeckSyncAssertWeights" => Some(plan_deck_sync_assert_weights(args)),
        _ => None,
    }
}

pub fn plan_deck_sync_export(args: &Value) -> KnResult<Value> {
    plan::plan_export(args)
}

pub fn plan_deck_sync_receive(args: &Value) -> KnResult<Value> {
    receive::plan_receive(args)
}

pub fn plan_deck_sync_list(args: &Value) -> KnResult<Value> {
    plan::plan_list(args)
}

pub fn plan_deck_sync_resolve(args: &Value) -> KnResult<Value> {
    receive::plan_resolve(args)
}

pub fn plan_deck_sync_assert_weights(args: &Value) -> KnResult<Value> {
    plan::plan_assert_weights(args)
}
