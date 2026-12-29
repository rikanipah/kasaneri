//! 单卡重置、卡片登记、启停与批量撤销的纯计划（对齐桌面 `src/study/lifecycle/resets.ts`、
//! `enrollment.ts` 与 `clear-exchange.ts`）。不访问数据库、不产生副作用；输入为调用方读取的
//! 只读快照，输出为逐条等价的写入计划、事件详情、保留/清除范围与冲突计数。歧义处以现行 TS 为准：
//! `clearAlgorithm` 仅在升序优先度库捕获清除凭据，非升序库优先度取 `min(9, defaultPriority)`；
//! 批量启停的留存判断拦截按 `StudyLifecycle.setEnabledBatch` 包装层先于决定校验执行。
mod common;
mod enable;
mod enrollment;
mod receipt;
mod reset;
mod restore;
use common::invalid;
pub use enable::{enable_batch_plan, enable_plan};
pub use enrollment::{preview_enrollment, register_plan};
use kn_kernel::KnResult;
pub use reset::{reset_batch_plan, reset_plan};
pub use restore::restore_plan;
use serde_json::Value;
/// 计划总入口：`op` 取 `reset` / `resetBatch` / `previewEnrollment` / `register` /
/// `setEnabled` / `setEnabledBatch` / `restoreEnabledBatch`。
pub fn plan(op: &str, args: &Value) -> KnResult<Value> {
    match op {
        "todoResetDefaults" => reset::todo_reset_defaults(args),
        "reset" => reset_plan(args),
        "resetBatch" => reset_batch_plan(args),
        "previewEnrollment" => preview_enrollment(args),
        "register" => register_plan(args),
        "setEnabled" => enable_plan(args),
        "setEnabledBatch" => enable_batch_plan(args),
        "restoreEnabledBatch" => restore_plan(args),
        _ => Err(invalid("不支持的启停计划操作。")),
    }
}
#[cfg(test)]
#[path = "mobile_lifecycle_plan_tests.rs"]
mod tests;
