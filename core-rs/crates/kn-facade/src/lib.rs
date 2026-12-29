//! L3 统一业务门面层：向外暴露 FSRS-6、纯业务领域规则、Schema 48 存储与同步能力（严禁 unsafe）。
#![forbid(unsafe_code)]

pub mod domain;
#[cfg(test)]
mod domain_tests;
pub mod fsrs6;
pub mod storage;
pub mod sync;
