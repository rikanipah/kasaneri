//! L4 PC N-API FSRS-6 进程内训练任务表（同步线程安全，仅托管取消控制，不持锁执行训练）。
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex, MutexGuard};

use kn_facade::fsrs6::TrainingControl;
use kn_kernel::{KnError, KnResult};
use napi::bindgen_prelude::*;
use napi_derive::napi;

use crate::guard_ffi;

static TRAINING_TASKS: LazyLock<Mutex<HashMap<String, TrainingControl>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn lock_tasks() -> KnResult<MutexGuard<'static, HashMap<String, TrainingControl>>> {
    TRAINING_TASKS
        .lock()
        .map_err(|_| KnError::Internal("训练任务表锁异常".to_string()))
}

#[napi]
pub fn fsrs6_begin_task(id: String) -> Result<bool> {
    guard_ffi(|| {
        let mut tasks = lock_tasks()?;
        if tasks.contains_key(&id) {
            return Ok(false);
        }
        tasks.insert(id, TrainingControl::default());
        Ok(true)
    })
}

#[napi]
pub fn fsrs6_cancel_task(id: String) -> Result<bool> {
    guard_ffi(|| {
        let mut tasks = lock_tasks()?;
        let Some(control) = tasks.get_mut(&id) else {
            return Ok(false);
        };
        if control.cancelled() {
            return Ok(false);
        }
        control.cancel();
        Ok(true)
    })
}

#[napi]
pub fn fsrs6_end_task(id: String) -> Result<bool> {
    guard_ffi(|| {
        let mut tasks = lock_tasks()?;
        Ok(tasks
            .remove(&id)
            .map(|control| control.cancelled())
            .unwrap_or(false))
    })
}

pub(crate) fn lookup(id: Option<&str>) -> KnResult<Option<TrainingControl>> {
    let Some(id) = id else {
        return Ok(None);
    };
    let tasks = lock_tasks()?;
    match tasks.get(id) {
        Some(control) => Ok(Some(control.clone())),
        None => Err(KnError::InvalidInput(format!("训练任务不存在：{id}"))),
    }
}
