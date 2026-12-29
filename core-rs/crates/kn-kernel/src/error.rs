//! Kasaneri 核心统一错误类型（严禁 panic 穿过边界，统一转为结构化错误）。
use serde::{Deserialize, Serialize};
use thiserror::Error;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Error)]
#[serde(tag = "code", content = "message", rename_all = "SCREAMING_SNAKE_CASE")]
pub enum KnError {
    #[error("无效的输入参数：{0}")]
    InvalidInput(String),
    #[error("不支持的模型版本（仅限 FSRS-6）：{0}")]
    UnsupportedModel(String),
    #[error("可用复习记录不足：{0}")]
    InsufficientSamples(String),
    #[error("算法计算失败：{0}")]
    ComputationFailed(String),
    #[error("数据序列化错误：{0}")]
    Serialization(String),
    #[error("存储层读写失败：{0}")]
    Storage(String),
    #[error("资料库完整性校验失败：{0}")]
    IntegrityViolation(String),
    #[error("不支持的资料库版本：{0}")]
    UnsupportedSchema(String),
    #[error("同步协议或网络异常：{0}")]
    Sync(String),
    #[error("文件系统或网络 IO 失败：{0}")]
    Io(String),
    #[error("内部状态异常：{0}")]
    Internal(String),
}

pub type KnResult<T> = Result<T, KnError>;
