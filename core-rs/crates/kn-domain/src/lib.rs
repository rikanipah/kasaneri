//! L2 跨端共享纯业务领域核：学习日边界、三层间隔、待办排程、复习排程、负载均衡、先修 DAG 与搜索语法（严禁 unsafe）。
#![forbid(unsafe_code)]

pub mod card_state_plan;
pub mod dispersion;
pub mod due_bounds;
pub mod load_balance;
pub mod names;
pub mod prerequisites;
pub mod quota;
pub mod review_queue_order;
pub mod review_steps;
pub mod search_prefix;
pub mod search_syntax;
pub mod study_day;
pub mod study_interval;
pub mod todo_cycle;
pub mod todo_due;
pub mod todo_queue;
