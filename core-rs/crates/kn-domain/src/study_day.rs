//! 学习日和实际日默认按 UTC 计算。显式时区仅用于时间转换和外部格式适配。
use chrono::{
    DateTime, Days, FixedOffset, LocalResult, NaiveDate, NaiveDateTime, TimeZone, Timelike, Utc,
};
use chrono_tz::Tz;
use kn_kernel::{KnError, KnResult};
use serde::{Deserialize, Serialize};

pub const DAY_MS: i64 = 86_400_000;
const EPOCH_2020_01_01_DAYS: i64 = 18_262; // 2020-01-01 距 1970-01-01 的天数

/// 时区规格：支持 IANA 名称（如 "Asia/Shanghai"、"America/New_York"）、固定东偏分钟数，缺省为 UTC。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum TzSpec {
    OffsetMinutes(i32),
    Iana(String),
}

enum ResolvedTz {
    Iana(Tz),
    Fixed(FixedOffset),
    Utc,
}

fn resolve_tz(tz: Option<&TzSpec>) -> KnResult<ResolvedTz> {
    match tz {
        None => Ok(ResolvedTz::Utc),
        Some(TzSpec::OffsetMinutes(mins)) => {
            let secs = mins
                .checked_mul(60)
                .ok_or_else(|| KnError::InvalidInput(format!("无效时区偏移分钟：{mins}")))?;
            let offset = FixedOffset::east_opt(secs)
                .ok_or_else(|| KnError::InvalidInput(format!("时区偏移超界：{mins}")))?;
            Ok(ResolvedTz::Fixed(offset))
        }
        Some(TzSpec::Iana(raw)) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Ok(ResolvedTz::Utc);
            }
            if let Ok(mins) = trimmed.parse::<i32>() {
                return resolve_tz(Some(&TzSpec::OffsetMinutes(mins)));
            }
            let parsed = trimmed
                .parse::<Tz>()
                .map_err(|_| KnError::InvalidInput(format!("未知 IANA 时区：{trimmed}")))?;
            Ok(ResolvedTz::Iana(parsed))
        }
    }
}

fn to_civil_date(ms: i64, tz: &ResolvedTz) -> KnResult<NaiveDate> {
    let utc = DateTime::<Utc>::from_timestamp_millis(ms)
        .ok_or_else(|| KnError::InvalidInput(format!("时间戳超界：{ms}")))?;
    Ok(match tz {
        ResolvedTz::Iana(z) => utc.with_timezone(z).date_naive(),
        ResolvedTz::Fixed(off) => utc.with_timezone(off).date_naive(),
        ResolvedTz::Utc => utc.date_naive(),
    })
}

fn local_hour_and_minute(ms: i64, tz: &ResolvedTz) -> KnResult<(u32, u32)> {
    let utc = DateTime::<Utc>::from_timestamp_millis(ms)
        .ok_or_else(|| KnError::InvalidInput(format!("时间戳超界：{ms}")))?;
    Ok(match tz {
        ResolvedTz::Iana(z) => {
            let dt = utc.with_timezone(z);
            (dt.hour(), dt.minute())
        }
        ResolvedTz::Fixed(off) => {
            let dt = utc.with_timezone(off);
            (dt.hour(), dt.minute())
        }
        ResolvedTz::Utc => (utc.hour(), utc.minute()),
    })
}

fn offset_ms_at(ms: i64, tz: &ResolvedTz) -> KnResult<i64> {
    let utc = DateTime::<Utc>::from_timestamp_millis(ms)
        .ok_or_else(|| KnError::InvalidInput(format!("时间戳超界：{ms}")))?;
    let secs: i64 = match tz {
        ResolvedTz::Iana(z) => {
            i64::from(chrono::Offset::fix(utc.with_timezone(z).offset()).local_minus_utc())
        }
        ResolvedTz::Fixed(off) => i64::from(off.local_minus_utc()),
        ResolvedTz::Utc => 0,
    };
    Ok(secs * 1000)
}

/// 按 JS `Date.setHours` / Kotlin `ZoneId` 一致规则解析本地墙钟：
/// 重叠取较早瞬间，夏令时跳空按前一日偏移顺延。
fn resolve_wall_ms(date: NaiveDate, hour: u32, tz: &ResolvedTz) -> KnResult<i64> {
    let h = hour.min(23);
    let naive: NaiveDateTime = date
        .and_hms_opt(h, 0, 0)
        .ok_or_else(|| KnError::InvalidInput(format!("无效墙钟时间：{date} {h}:00")))?;
    let result = match tz {
        ResolvedTz::Iana(z) => z
            .from_local_datetime(&naive)
            .map(|dt| dt.timestamp_millis()),
        ResolvedTz::Fixed(off) => off
            .from_local_datetime(&naive)
            .map(|dt| dt.timestamp_millis()),
        ResolvedTz::Utc => Utc
            .from_local_datetime(&naive)
            .map(|dt| dt.timestamp_millis()),
    };
    match result {
        LocalResult::Single(ms) | LocalResult::Ambiguous(ms, _) => Ok(ms),
        LocalResult::None => {
            let target_utc = naive.and_utc().timestamp_millis();
            let prev_off = offset_ms_at(target_utc - DAY_MS, tz)?;
            Ok(target_utc - prev_off)
        }
    }
}

fn study_civil_date_resolved(now_ms: i64, hour: u32, tz: &ResolvedTz) -> KnResult<NaiveDate> {
    let date = to_civil_date(now_ms, tz)?;
    let boundary = resolve_wall_ms(date, hour, tz)?;
    if boundary > now_ms {
        date.pred_opt()
            .ok_or_else(|| KnError::InvalidInput("学习日日期下溢".to_string()))
    } else {
        Ok(date)
    }
}

fn shift_date(date: NaiveDate, days: i64) -> KnResult<NaiveDate> {
    if days >= 0 {
        let delta = u64::try_from(days)
            .map_err(|_| KnError::InvalidInput(format!("日期偏移超界：{days}")))?;
        date.checked_add_days(Days::new(delta))
            .ok_or_else(|| KnError::InvalidInput(format!("日期偏移溢出：{date} + {days}")))
    } else {
        let delta = days.unsigned_abs();
        date.checked_sub_days(Days::new(delta))
            .ok_or_else(|| KnError::InvalidInput(format!("日期偏移下溢：{date} {days}")))
    }
}

fn epoch_days(date: NaiveDate) -> i64 {
    i64::from(chrono::Datelike::num_days_from_ce(&date)) - 719_163
}

pub fn day_label(now_ms: i64, hour: u32, tz: Option<&TzSpec>) -> KnResult<String> {
    Ok(study_civil_date_resolved(now_ms, hour, &resolve_tz(tz)?)?.to_string())
}

pub fn day_start_ms(now_ms: i64, hour: u32, tz: Option<&TzSpec>) -> KnResult<i64> {
    offset_study_day_start(now_ms, hour, 0, tz)
}

pub fn offset_study_day_start(
    now_ms: i64,
    hour: u32,
    days: i64,
    tz: Option<&TzSpec>,
) -> KnResult<i64> {
    let resolved = resolve_tz(tz)?;
    let base = study_civil_date_resolved(now_ms, hour, &resolved)?;
    let target = shift_date(base, days)?;
    resolve_wall_ms(target, hour, &resolved)
}

pub fn next_day_start_ms(now_ms: i64, hour: u32, tz: Option<&TzSpec>) -> KnResult<i64> {
    offset_study_day_start(now_ms, hour, 1, tz)
}

pub fn study_day_index(now_ms: i64, hour: u32, tz: Option<&TzSpec>) -> KnResult<i64> {
    let resolved = resolve_tz(tz)?;
    let date = study_civil_date_resolved(now_ms, hour, &resolved)?;
    Ok(epoch_days(date) - EPOCH_2020_01_01_DAYS)
}

pub fn study_day_interval(
    from_ms: i64,
    to_ms: i64,
    hour: u32,
    tz: Option<&TzSpec>,
) -> KnResult<i64> {
    let resolved = resolve_tz(tz)?;
    let start = study_civil_date_resolved(from_ms, hour, &resolved)?;
    let end = study_civil_date_resolved(to_ms, hour, &resolved)?;
    Ok(epoch_days(end) - epoch_days(start))
}

/// 批量本地学习日起点与日期键（供统计窗口与日历单次跨桥）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StudyDayOffsetInfo {
    pub offset: i64,
    pub start_ms: i64,
    pub date_key: String,
}

pub fn study_day_offsets_batch(
    now_ms: i64,
    hour: u32,
    offsets: &[i64],
    tz: Option<&TzSpec>,
) -> KnResult<Vec<StudyDayOffsetInfo>> {
    let resolved = resolve_tz(tz)?;
    let base = study_civil_date_resolved(now_ms, hour, &resolved)?;
    let mut out = Vec::with_capacity(offsets.len());
    for &offset in offsets {
        let target = shift_date(base, offset)?;
        let start_ms = resolve_wall_ms(target, hour, &resolved)?;
        out.push(StudyDayOffsetInfo {
            offset,
            start_ms,
            date_key: target.format("%Y-%m-%d").to_string(),
        });
    }
    Ok(out)
}

/// 15 分钟桶学习日定位结果（供批量统计零重复 Date 分配）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StudyDayBucketInfo {
    pub bucket: i64,
    pub date_key: String,
    pub day_offset: i64,
    pub prev_second_day_offset: i64,
    pub local_hour: u32,
}

pub fn study_day_buckets_batch(
    today_start_ms: i64,
    hour: u32,
    buckets: &[i64],
    tz: Option<&TzSpec>,
) -> KnResult<Vec<StudyDayBucketInfo>> {
    let resolved = resolve_tz(tz)?;
    let today_date = to_civil_date(today_start_ms, &resolved)?;
    let today_epoch = epoch_days(today_date);
    let mut out = Vec::with_capacity(buckets.len());
    for &bucket in buckets {
        let at = bucket
            .checked_mul(900_000)
            .ok_or_else(|| KnError::InvalidInput(format!("桶号超界：{bucket}")))?;
        let cur_date = study_civil_date_resolved(at, hour, &resolved)?;
        let cur_offset = epoch_days(cur_date) - today_epoch;
        let (local_hour, local_min) = local_hour_and_minute(at, &resolved)?;
        let prev_offset = if local_min == 0 {
            let prev_date = study_civil_date_resolved(at - 1000, hour, &resolved)?;
            epoch_days(prev_date) - today_epoch
        } else {
            cur_offset
        };
        out.push(StudyDayBucketInfo {
            bucket,
            date_key: cur_date.format("%Y-%m-%d").to_string(),
            day_offset: cur_offset,
            prev_second_day_offset: prev_offset,
            local_hour,
        });
    }
    Ok(out)
}

/// 严格校验公历日期 YYYY-MM-DD（拒绝 0000 年与顺延月日）。
pub fn valid_study_date(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return false;
    }
    if !bytes
        .iter()
        .enumerate()
        .all(|(i, b)| i == 4 || i == 7 || b.is_ascii_digit())
    {
        return false;
    }
    if value.starts_with("0000") {
        return false;
    }
    let year: i32 = match value[0..4].parse() {
        Ok(v) => v,
        Err(_) => return false,
    };
    let month: u32 = match value[5..7].parse() {
        Ok(v) => v,
        Err(_) => return false,
    };
    let day: u32 = match value[8..10].parse() {
        Ok(v) => v,
        Err(_) => return false,
    };
    NaiveDate::from_ymd_opt(year, month, day).is_some()
}

/// 训练与回放的学习日起点：数字时间戳保原义，YYYY-MM-DD 按目标时区解析墙钟。
pub fn study_history_cutoff_str(day_str: &str, hour: i32, tz: Option<&TzSpec>) -> i64 {
    let trimmed = day_str.trim();
    if !valid_study_date(trimmed) || !(0..=23).contains(&hour) {
        return 0;
    }
    let Ok(date) = NaiveDate::parse_from_str(trimmed, "%Y-%m-%d") else {
        return 0;
    };
    let Ok(resolved) = resolve_tz(tz) else {
        return 0;
    };
    resolve_wall_ms(date, hour as u32, &resolved).unwrap_or(0)
}

/// 解析时间戳（支持 epoch ms 数值或 ISO-8601 字符串）。
pub fn parse_timestamp_ms(raw: &serde_json::Value) -> Option<i64> {
    match raw {
        serde_json::Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                Some(i)
            } else {
                n.as_f64()
                    .filter(|v| v.is_finite())
                    .map(|v| v.trunc() as i64)
            }
        }
        serde_json::Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                return None;
            }
            if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
                return Some(dt.timestamp_millis());
            }
            if let Ok(dt) = DateTime::parse_from_rfc3339(&trimmed.to_uppercase()) {
                return Some(dt.timestamp_millis());
            }
            trimmed
                .parse::<f64>()
                .ok()
                .filter(|v| v.is_finite())
                .map(|v| v.trunc() as i64)
        }
        _ => None,
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledIntervalState {
    pub final_interval_days: Option<f64>,
    pub scheduled_days: Option<f64>,
    pub state: Option<i32>,
    pub day_learning: Option<i32>,
    pub last_review_at: Option<serde_json::Value>,
    pub due_at: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledIntervalBatchItem {
    pub state: ScheduledIntervalState,
    pub queue_due_at: i64,
}

fn scheduled_interval_days_resolved(
    state: &ScheduledIntervalState,
    queue_due_at: i64,
    hour: u32,
    resolved: &ResolvedTz,
) -> KnResult<f64> {
    if let Some(final_days) = state.final_interval_days.filter(|v| v.is_finite()) {
        return Ok(final_days);
    }
    let last = state.last_review_at.as_ref().and_then(parse_timestamp_ms);
    let due_at = state
        .due_at
        .as_ref()
        .and_then(parse_timestamp_ms)
        .unwrap_or(queue_due_at);
    if let Some(last_ms) = last {
        let st = state.state.unwrap_or(0);
        let last_date = study_civil_date_resolved(last_ms, hour, resolved)?;
        let interday = state.day_learning == Some(1)
            || (state.day_learning.is_none()
                && (st == 1 || st == 3)
                && due_at >= resolve_wall_ms(shift_date(last_date, 1)?, hour, resolved)?);
        if st == 2 || interday {
            let due_date = study_civil_date_resolved(due_at, hour, resolved)?;
            return Ok((epoch_days(due_date) - epoch_days(last_date)) as f64);
        }
        return Ok((due_at - last_ms) as f64 / DAY_MS as f64);
    }
    Ok(state
        .scheduled_days
        .filter(|v| v.is_finite())
        .unwrap_or(0.0))
}

pub fn scheduled_interval_days(
    state: &ScheduledIntervalState,
    queue_due_at: i64,
    hour: u32,
    tz: Option<&TzSpec>,
) -> KnResult<f64> {
    let resolved = resolve_tz(tz)?;
    scheduled_interval_days_resolved(state, queue_due_at, hour, &resolved)
}

pub fn scheduled_interval_days_batch(
    items: &[ScheduledIntervalBatchItem],
    hour: u32,
    tz: Option<&TzSpec>,
) -> KnResult<Vec<f64>> {
    let resolved = resolve_tz(tz)?;
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        out.push(scheduled_interval_days_resolved(
            &item.state,
            item.queue_due_at,
            hour,
            &resolved,
        )?);
    }
    Ok(out)
}

/// 返回本地学习日的星期几（0=周一 .. 6=周日），供轻松日容量计算复用。
pub fn study_weekday_mon0(ms: i64, tz: Option<&TzSpec>) -> KnResult<usize> {
    let resolved = resolve_tz(tz)?;
    let date = to_civil_date(ms, &resolved)?;
    Ok(chrono::Datelike::weekday(&date).num_days_from_monday() as usize)
}

#[cfg(test)]
#[path = "study_day_tests.rs"]
mod tests;
