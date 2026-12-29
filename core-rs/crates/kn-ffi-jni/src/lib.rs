//! L4 安卓 JNI 胶水层：零业务逻辑，统一 JSON 封包往返，所有入口经 catch_unwind 严禁 panic 穿透 JNI。
mod domain;
mod storage;
mod sync;

use std::panic::{catch_unwind, AssertUnwindSafe};

pub use domain::Java_com_incremental_reading_CoreNative_domainCallJson;
pub use storage::Java_com_incremental_reading_CoreNative_storageCallJson;
pub use sync::Java_com_incremental_reading_CoreNative_syncCallJson;

use jni::objects::{JClass, JString};
use jni::sys::jstring;
use jni::JNIEnv;
use kn_facade::fsrs6;
use kn_kernel::{
    CmrrOptions, Fsrs6ForwardInput, Fsrs6StepInput, KnError, KnResult, RetentionDayBounds,
    RetentionRowInput,
};
use serde::{Deserialize, Serialize};

#[derive(Serialize)]
struct JniEnvelope<T: Serialize> {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    data: Option<T>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<KnError>,
}

fn encode_result<T: Serialize>(res: KnResult<T>) -> String {
    let env = match res {
        Ok(data) => JniEnvelope {
            ok: true,
            data: Some(data),
            error: None,
        },
        Err(err) => JniEnvelope {
            ok: false,
            data: None,
            error: Some(err),
        },
    };
    serde_json::to_string(&env).unwrap_or_else(|_| {
        r#"{"ok":false,"error":{"code":"SERIALIZATION","message":"JSON 序列化失败"}}"#.to_string()
    })
}

fn make_jstring(env: &mut JNIEnv, text: &str) -> jstring {
    match env.new_string(text) {
        Ok(s) => s.into_raw(),
        Err(_) => std::ptr::null_mut(),
    }
}

pub(crate) fn read_jstring(env: &mut JNIEnv, input: &JString) -> KnResult<String> {
    env.get_string(input)
        .map(Into::into)
        .map_err(|e| KnError::InvalidInput(format!("JNI 字符串解码失败：{e}")))
}

pub(crate) fn run_json_bridge<T, F>(env: &mut JNIEnv, f: F) -> jstring
where
    T: Serialize,
    F: FnOnce(&mut JNIEnv) -> KnResult<T>,
{
    let payload = match catch_unwind(AssertUnwindSafe(|| f(env))) {
        Ok(res) => encode_result(res),
        Err(_) => encode_result::<()>(Err(KnError::Internal(
            "Rust 核心内部异常，已在 JNI 边界安全拦截。".to_string(),
        ))),
    };
    make_jstring(env, &payload)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CmrrRequest {
    weights: Option<Vec<f64>>,
    maximum_interval: Option<u32>,
    horizon_days: Option<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RetentionRequest {
    rows: Vec<RetentionRowInput>,
    now_ms: i64,
    bounds: RetentionDayBounds,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CurveRequest {
    stability: f32,
    elapsed_days: f32,
    w20: f32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NextIntervalRequest {
    stability: f32,
    desired_retention: f32,
    w20: f32,
}

#[no_mangle]
pub extern "system" fn Java_com_incremental_reading_CoreNative_coreVersion(
    mut env: JNIEnv,
    _class: JClass,
) -> jstring {
    run_json_bridge(&mut env, |_| Ok(fsrs6::CORE_VERSION))
}

#[no_mangle]
pub extern "system" fn Java_com_incremental_reading_CoreNative_fsrs6StepJson(
    mut env: JNIEnv,
    _class: JClass,
    input_json: JString,
) -> jstring {
    run_json_bridge(&mut env, |e| {
        let raw = read_jstring(e, &input_json)?;
        let input: Fsrs6StepInput =
            serde_json::from_str(&raw).map_err(|err| KnError::Serialization(err.to_string()))?;
        fsrs6::step(&input)
    })
}

#[no_mangle]
pub extern "system" fn Java_com_incremental_reading_CoreNative_fsrs6ForwardJson(
    mut env: JNIEnv,
    _class: JClass,
    input_json: JString,
) -> jstring {
    run_json_bridge(&mut env, |e| {
        let raw = read_jstring(e, &input_json)?;
        let input: Fsrs6ForwardInput =
            serde_json::from_str(&raw).map_err(|err| KnError::Serialization(err.to_string()))?;
        fsrs6::forward(&input)
    })
}

#[no_mangle]
pub extern "system" fn Java_com_incremental_reading_CoreNative_fsrs6ForgettingCurveJson(
    mut env: JNIEnv,
    _class: JClass,
    input_json: JString,
) -> jstring {
    run_json_bridge(&mut env, |e| {
        let raw = read_jstring(e, &input_json)?;
        let req: CurveRequest =
            serde_json::from_str(&raw).map_err(|err| KnError::Serialization(err.to_string()))?;
        Ok(fsrs6::forgetting_curve(
            req.stability,
            req.elapsed_days,
            req.w20,
        ))
    })
}

#[no_mangle]
pub extern "system" fn Java_com_incremental_reading_CoreNative_fsrs6NextIntervalJson(
    mut env: JNIEnv,
    _class: JClass,
    input_json: JString,
) -> jstring {
    run_json_bridge(&mut env, |e| {
        let raw = read_jstring(e, &input_json)?;
        let req: NextIntervalRequest =
            serde_json::from_str(&raw).map_err(|err| KnError::Serialization(err.to_string()))?;
        fsrs6::next_interval(req.stability, req.desired_retention, req.w20)
    })
}

#[no_mangle]
pub extern "system" fn Java_com_incremental_reading_CoreNative_computeCmrrJson(
    mut env: JNIEnv,
    _class: JClass,
    input_json: JString,
) -> jstring {
    run_json_bridge(&mut env, |e| {
        let raw = read_jstring(e, &input_json)?;
        let req: CmrrRequest =
            serde_json::from_str(&raw).map_err(|err| KnError::Serialization(err.to_string()))?;
        Ok(fsrs6::compute_cmrr(
            req.weights.as_deref(),
            CmrrOptions {
                maximum_interval: req.maximum_interval,
                horizon_days: req.horizon_days,
            },
        ))
    })
}

#[no_mangle]
pub extern "system" fn Java_com_incremental_reading_CoreNative_optimizeFsrs6CsvJson(
    mut env: JNIEnv,
    _class: JClass,
    input_json: JString,
) -> jstring {
    run_json_bridge(&mut env, |e| {
        let raw = read_jstring(e, &input_json)?;
        let req: fsrs6::Fsrs6CsvOptimizeRequest =
            serde_json::from_str(&raw).map_err(|err| KnError::Serialization(err.to_string()))?;
        fsrs6::optimize_from_csv(&req)
    })
}

#[no_mangle]
pub extern "system" fn Java_com_incremental_reading_CoreNative_retentionReportJson(
    mut env: JNIEnv,
    _class: JClass,
    input_json: JString,
) -> jstring {
    run_json_bridge(&mut env, |e| {
        let raw = read_jstring(e, &input_json)?;
        let req: RetentionRequest =
            serde_json::from_str(&raw).map_err(|err| KnError::Serialization(err.to_string()))?;
        Ok(fsrs6::retention_report(&req.rows, req.now_ms, req.bounds))
    })
}
