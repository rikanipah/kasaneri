//! 相对到期日（prop:due）学习日差边界计算，跨端统一按本地日历学习日切分并免疫夏令时。
use crate::study_day::{offset_study_day_start, TzSpec};
use kn_kernel::{KnError, KnResult};
use serde::{Deserialize, Serialize};

pub const MAX_DUE_OFFSET_DAYS: i64 = 365_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum PropDueBounds {
    AlwaysFalse,
    AlwaysTrue,
    #[serde(rename_all = "camelCase")]
    Range {
        min_inclusive: i64,
        max_exclusive: i64,
    },
    #[serde(rename_all = "camelCase")]
    OutsideRange {
        min_inclusive: i64,
        max_exclusive: i64,
    },
    #[serde(rename_all = "camelCase")]
    AtLeast {
        min_inclusive: i64,
    },
    #[serde(rename_all = "camelCase")]
    Before {
        max_exclusive: i64,
    },
}

/// 将 `study_day_interval(now_ms, due_at, hour, tz) <op> rhs` 精确转换为到期时间戳边界。
pub fn prop_due_bounds(
    now_ms: i64,
    hour: u32,
    op: &str,
    rhs: f64,
    tz: Option<&TzSpec>,
) -> KnResult<PropDueBounds> {
    if !rhs.is_finite() {
        return Err(KnError::InvalidInput("相对到期日需要有限数字".into()));
    }
    let max = MAX_DUE_OFFSET_DAYS as f64;
    let start = |days: i64| offset_study_day_start(now_ms, hour, days, tz);
    let exact = rhs.fract() == 0.0 && (-max..=max).contains(&rhs);
    match op {
        "=" => {
            if !exact {
                return Ok(PropDueBounds::AlwaysFalse);
            }
            let k = rhs as i64;
            Ok(PropDueBounds::Range {
                min_inclusive: start(k)?,
                max_exclusive: start(k + 1)?,
            })
        }
        "!=" | "<>" => {
            if !exact {
                return Ok(PropDueBounds::AlwaysTrue);
            }
            let k = rhs as i64;
            Ok(PropDueBounds::OutsideRange {
                min_inclusive: start(k)?,
                max_exclusive: start(k + 1)?,
            })
        }
        "<" | "<=" => {
            let hi = if op == "<" {
                rhs.ceil()
            } else {
                rhs.floor() + 1.0
            };
            if hi > max {
                return Ok(PropDueBounds::AlwaysTrue);
            }
            if hi < -max {
                return Ok(PropDueBounds::AlwaysFalse);
            }
            Ok(PropDueBounds::Before {
                max_exclusive: start(hi as i64)?,
            })
        }
        ">" | ">=" => {
            let lo = if op == ">" {
                rhs.floor() + 1.0
            } else {
                rhs.ceil()
            };
            if lo < -max {
                return Ok(PropDueBounds::AlwaysTrue);
            }
            if lo > max {
                return Ok(PropDueBounds::AlwaysFalse);
            }
            Ok(PropDueBounds::AtLeast {
                min_inclusive: start(lo as i64)?,
            })
        }
        _ => Err(KnError::InvalidInput(format!("不支持的比较运算符：{op}"))),
    }
}

impl PropDueBounds {
    pub fn matches(&self, due_ms: i64) -> bool {
        match *self {
            Self::AlwaysFalse => false,
            Self::AlwaysTrue => true,
            Self::Range {
                min_inclusive,
                max_exclusive,
            } => due_ms >= min_inclusive && due_ms < max_exclusive,
            Self::OutsideRange {
                min_inclusive,
                max_exclusive,
            } => due_ms < min_inclusive || due_ms >= max_exclusive,
            Self::AtLeast { min_inclusive } => due_ms >= min_inclusive,
            Self::Before { max_exclusive } => due_ms < max_exclusive,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::study_day::study_day_interval;
    use chrono::DateTime;

    fn ts(iso: &str) -> i64 {
        DateTime::parse_from_rfc3339(iso)
            .map(|d| d.timestamp_millis())
            .unwrap_or(0)
    }

    fn cmp(lhs: i64, op: &str, rhs: f64) -> bool {
        let lhs = lhs as f64;
        match op {
            "=" => lhs == rhs,
            "!=" | "<>" => lhs != rhs,
            "<" => lhs < rhs,
            "<=" => lhs <= rhs,
            ">" => lhs > rhs,
            ">=" => lhs >= rhs,
            _ => false,
        }
    }

    fn assert_equiv(now: i64, due: i64, hour: u32, tz: &TzSpec) {
        let diff = study_day_interval(now, due, hour, Some(tz)).unwrap_or(i64::MIN);
        for op in ["=", "!=", "<>", "<", "<=", ">", ">="] {
            for rhs in [-3.0, -1.5, -1.0, -0.5, 0.0, 0.5, 1.0, 1.5, 5.0] {
                let b = prop_due_bounds(now, hour, op, rhs, Some(tz));
                assert!(b.is_ok(), "op={op} rhs={rhs}");
                if let Ok(bounds) = b {
                    assert_eq!(
                        bounds.matches(due),
                        cmp(diff, op, rhs),
                        "now={now} due={due} hour={hour} op={op} rhs={rhs} diff={diff} bounds={bounds:?}"
                    );
                }
            }
        }
    }

    #[test]
    fn cutoff_before_after_and_over_twelve_hours_same_day() {
        let tz = TzSpec::Iana("Asia/Shanghai".into());
        let before = ts("2026-05-11T03:59:00+08:00");
        let at = ts("2026-05-11T04:00:00+08:00");
        let early = ts("2026-05-11T04:05:00+08:00");
        let late = ts("2026-05-12T03:55:00+08:00");

        // 03:59 查当天 04:00 得 +1；04:00 再查得 0；04:00 查 03:59 得 -1
        assert_eq!(
            prop_due_bounds(before, 4, "=", 1.0, Some(&tz))
                .ok()
                .map(|b| b.matches(at)),
            Some(true)
        );
        assert_eq!(
            prop_due_bounds(before, 4, "=", 0.0, Some(&tz))
                .ok()
                .map(|b| b.matches(at)),
            Some(false)
        );
        assert_eq!(
            prop_due_bounds(at, 4, "=", 0.0, Some(&tz))
                .ok()
                .map(|b| b.matches(at)),
            Some(true)
        );
        assert_eq!(
            prop_due_bounds(at, 4, "=", -1.0, Some(&tz))
                .ok()
                .map(|b| b.matches(before)),
            Some(true)
        );

        // 同学习日相隔 23h50m（>12h）仍属于 prop:due=0
        assert_eq!(
            prop_due_bounds(early, 4, "=", 0.0, Some(&tz))
                .ok()
                .map(|b| b.matches(late)),
            Some(true)
        );
        assert_eq!(
            prop_due_bounds(early, 4, "=", 1.0, Some(&tz))
                .ok()
                .map(|b| b.matches(late)),
            Some(false)
        );

        for hour in [0, 4, 6, 23] {
            for &now in &[before, at, early] {
                for &due in &[before, at, early, late] {
                    assert_equiv(now, due, hour, &tz);
                }
            }
        }
    }

    #[test]
    fn new_york_dst_spring_23h_and_fall_25h() {
        let tz = TzSpec::Iana("America/New_York".into());
        // 春季 2026-03-07 04:00 EST -> 2026-03-08 04:00 EDT 仅 23 小时，为 +1
        let spring_now = ts("2026-03-07T04:00:00-05:00");
        let spring_next = ts("2026-03-08T04:00:00-04:00");
        assert_eq!(spring_next - spring_now, 23 * 3_600_000);
        assert_equiv(spring_now, spring_next, 4, &tz);
        assert_eq!(
            prop_due_bounds(spring_now, 4, "=", 1.0, Some(&tz))
                .ok()
                .map(|b| b.matches(spring_next)),
            Some(true)
        );

        // 秋季 2026-10-31 04:00 EDT -> 2026-11-01 03:59 EST 共 24h59m，仍为 0
        let fall_now = ts("2026-10-31T04:00:00-04:00");
        let fall_same = ts("2026-11-01T03:59:00-05:00");
        let fall_next = ts("2026-11-01T04:00:00-05:00");
        assert_eq!(fall_next - fall_now, 25 * 3_600_000);
        assert_equiv(fall_now, fall_same, 4, &tz);
        assert_equiv(fall_now, fall_next, 4, &tz);
        assert_eq!(
            prop_due_bounds(fall_now, 4, "=", 0.0, Some(&tz))
                .ok()
                .map(|b| b.matches(fall_same)),
            Some(true)
        );
        assert_eq!(
            prop_due_bounds(fall_now, 4, "=", 1.0, Some(&tz))
                .ok()
                .map(|b| b.matches(fall_next)),
            Some(true)
        );
    }

    #[test]
    fn rejects_non_finite_and_clamps_extreme_offsets() {
        let tz = TzSpec::Iana("UTC".into());
        let now = ts("2026-05-11T12:00:00Z");
        assert!(prop_due_bounds(now, 4, "=", f64::NAN, Some(&tz)).is_err());
        assert!(prop_due_bounds(now, 4, "=", f64::INFINITY, Some(&tz)).is_err());
        assert_eq!(
            prop_due_bounds(now, 4, "=", 999_999.0, Some(&tz)).ok(),
            Some(PropDueBounds::AlwaysFalse)
        );
        assert_eq!(
            prop_due_bounds(now, 4, "<=", 999_999.0, Some(&tz)).ok(),
            Some(PropDueBounds::AlwaysTrue)
        );
        assert_eq!(
            prop_due_bounds(now, 4, ">=", 999_999.0, Some(&tz)).ok(),
            Some(PropDueBounds::AlwaysFalse)
        );
    }
}
