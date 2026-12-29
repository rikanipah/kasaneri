//! L4 安卓 JNI 纯业务领域单入口 dispatch（零业务逻辑，全入口 catch_unwind）。
use jni::objects::{JClass, JString};
use jni::sys::jstring;
use jni::JNIEnv;
use kn_facade::domain::dispatch_domain_json;
use kn_kernel::KnError;
use serde::Deserialize;
use serde_json::Value;

use crate::{read_jstring, run_json_bridge};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DomainCall {
    op: String,
    #[serde(default)]
    args: Value,
}

#[no_mangle]
pub extern "system" fn Java_com_incremental_reading_CoreNative_domainCallJson(
    mut env: JNIEnv,
    _class: JClass,
    input_json: JString,
) -> jstring {
    run_json_bridge(&mut env, |e| {
        let raw = read_jstring(e, &input_json)?;
        let call: DomainCall =
            serde_json::from_str(&raw).map_err(|err| KnError::Serialization(err.to_string()))?;
        dispatch_domain_json(&call.op, call.args)
    })
}
