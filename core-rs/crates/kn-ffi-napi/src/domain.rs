//! L4 PC N-API 纯业务领域胶水层：零业务逻辑，统一捕获 panic。
use kn_facade::domain::{dispatch_domain_json, study_day};
use kn_kernel::KnError;
use napi::bindgen_prelude::Result;
use napi_derive::napi;
use serde_json::Value;

use crate::guard_ffi;

const JS_MAX_DATE_MS: f64 = 8_640_000_000_000_000.0;

fn in_js_date_range(v: f64) -> bool {
    v.is_finite() && v.abs() <= JS_MAX_DATE_MS
}

fn parse_tz_opt(tz: Option<String>) -> Option<study_day::TzSpec> {
    tz.filter(|s| !s.trim().is_empty())
        .map(study_day::TzSpec::Iana)
}

#[napi]
pub fn domain_call_json(op: String, args_json: String) -> Result<String> {
    guard_ffi(|| {
        let args: Value = if args_json.trim().is_empty() {
            Value::Object(serde_json::Map::new())
        } else {
            serde_json::from_str(&args_json).map_err(|e| KnError::Serialization(e.to_string()))?
        };
        let out = dispatch_domain_json(&op, args)?;
        serde_json::to_string(&out).map_err(|e| KnError::Serialization(e.to_string()))
    })
}

#[napi]
pub fn study_day_start_ms(now_ms: f64, hour: u32, tz: Option<String>) -> Result<f64> {
    guard_ffi(|| {
        if !in_js_date_range(now_ms) {
            return Ok(f64::NAN);
        }
        let spec = parse_tz_opt(tz);
        let ms = study_day::day_start_ms(now_ms.trunc() as i64, hour, spec.as_ref())?;
        Ok(ms as f64)
    })
}

#[napi]
pub fn study_offset_day_start_ms(
    now_ms: f64,
    hour: u32,
    days: f64,
    tz: Option<String>,
) -> Result<f64> {
    guard_ffi(|| {
        if !in_js_date_range(now_ms) || !days.is_finite() {
            return Ok(f64::NAN);
        }
        let spec = parse_tz_opt(tz);
        match study_day::offset_study_day_start(
            now_ms.trunc() as i64,
            hour,
            days.trunc() as i64,
            spec.as_ref(),
        ) {
            Ok(ms) if (ms as f64).abs() <= JS_MAX_DATE_MS => Ok(ms as f64),
            _ => Ok(f64::NAN),
        }
    })
}

#[napi]
pub fn study_day_interval(from_ms: f64, to_ms: f64, hour: u32, tz: Option<String>) -> Result<f64> {
    guard_ffi(|| {
        if !in_js_date_range(from_ms) || !in_js_date_range(to_ms) {
            return Ok(f64::NAN);
        }
        let spec = parse_tz_opt(tz);
        let diff = study_day::study_day_interval(
            from_ms.trunc() as i64,
            to_ms.trunc() as i64,
            hour,
            spec.as_ref(),
        )?;
        Ok(diff as f64)
    })
}

#[napi]
pub fn study_day_index(now_ms: f64, hour: u32, tz: Option<String>) -> Result<f64> {
    guard_ffi(|| {
        if !in_js_date_range(now_ms) {
            return Ok(f64::NAN);
        }
        let spec = parse_tz_opt(tz);
        let idx = study_day::study_day_index(now_ms.trunc() as i64, hour, spec.as_ref())?;
        Ok(idx as f64)
    })
}

#[napi]
pub fn study_valid_date(value: String) -> Result<bool> {
    guard_ffi(|| Ok(study_day::valid_study_date(&value)))
}

#[napi]
pub fn study_history_cutoff(value: String, hour: i32, tz: Option<String>) -> Result<f64> {
    guard_ffi(|| {
        let spec = parse_tz_opt(tz);
        Ok(study_day::study_history_cutoff_str(&value, hour, spec.as_ref()) as f64)
    })
}
