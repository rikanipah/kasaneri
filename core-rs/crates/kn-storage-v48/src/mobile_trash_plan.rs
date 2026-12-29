//! 回收站纯计划：整枝软删/恢复、清空批次与子级提升。
//!
//! 行为基准为桌面端现行 TypeScript：
//! - `src/data/repositories/trash-branch.ts`（整枝删除校验与重试）
//! - `src/data/repositories/trash-store.ts`（remove / restore / folder_id 重算）
//! - `src/data/repositories/trash-clear.ts`（默认文件夹清空、批次标记与过滤）
//! - `src/data/repositories/trash-promotion.ts`（单项删除的子级提升记录）
//!
//! 与 `mobile_trash*.rs` 存在差异处一律以桌面 TS 为准，并在对应函数注明依据。
//! 本模块只做纯计算，不执行 IO；节点 `deleted_at` 使用 ISO 字符串，回收站
//! `deleted_at` 使用毫秒整数，与现有表约定一致。

mod clear;
mod common;
mod delete;
mod promotion;
mod restore;
mod restore_entries;

pub use clear::*;
pub use common::*;
pub use delete::*;
pub use promotion::*;
pub use restore::*;

use kn_kernel::KnResult;
use serde_json::Value;

// ---------------------------------------------------------------------------
// JSON 入口（供后续门面/过渡层挂载）
// ---------------------------------------------------------------------------

pub fn plan_delete_branch_json(args: &Value) -> KnResult<Value> {
    let input: DeleteBranchInput = parse_input(args)?;
    to_json(&plan_delete_branch(&input)?)
}

pub fn plan_restore_branch_json(args: &Value) -> KnResult<Value> {
    let input: RestoreBranchInput = parse_input(args)?;
    to_json(&plan_restore_branch(&input)?)
}

pub fn plan_clear_folder_json(args: &Value) -> KnResult<Value> {
    let input: ClearInput = parse_input(args)?;
    to_json(&plan_clear_folder(&input)?)
}

pub fn plan_restore_batch_json(args: &Value) -> KnResult<Value> {
    let input: BatchRestoreInput = parse_input(args)?;
    to_json(&plan_restore_batch(&input)?)
}

pub fn plan_promotion_json(args: &Value) -> KnResult<Value> {
    if args["targetsOnly"] == true {
        return to_json(&plan_promotion_targets(&parse_input(args)?)?);
    }
    if args.get("maxChildren").is_some() {
        return Err(kn_kernel::KnError::InvalidInput(
            "maxChildren 仅用于轻量模式。".into(),
        ));
    }
    to_json(&plan_promotion(&parse_input(args)?)?)
}
