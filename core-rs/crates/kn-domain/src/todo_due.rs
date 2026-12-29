//! 待办只调整实际落日，保留算法到期日和原始间隔。负载按 UTC 学习日批量读取。
use crate::study_day::{
    offset_study_day_start, study_day_interval, study_weekday_mon0, TzSpec, DAY_MS,
};
use kn_fsrs6::{constrained_fuzz_bounds, stable_random};
use kn_kernel::{KnError, KnResult};
use serde::{Deserialize, Serialize};

const UTC: Option<&TzSpec> = Some(&TzSpec::OffsetMinutes(0));
const RADIUS: i64 = 14;

#[derive(Deserialize)]
pub struct TodoDue {
    pub id: String,
    pub action: String,
    pub count: i64,
    pub at: i64,
    pub due: i64,
    pub interval: f64,
    pub hour: u32,
    pub fuzz: bool,
    pub capacity: [f64; 7],
}

#[derive(Deserialize)]
pub struct Load {
    pub due: i64,
    pub count: u64,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(untagged)]
pub enum DuePlan {
    Fixed { due: i64 },
    Window { start: i64, end: i64 },
}

impl TodoDue {
    pub fn plan(&self) -> KnResult<DuePlan> {
        if self.hour > 23
            || !self.interval.is_finite()
            || self.capacity.iter().any(|w| !w.is_finite() || *w <= 0.0)
        {
            return Err(KnError::InvalidInput("待办选日参数无效".into()));
        }
        let ideal = study_day_interval(self.at, self.due, self.hour, UTC)?;
        let fixed = DuePlan::Fixed { due: self.due };
        if ideal < 3 || (!self.fuzz && self.capacity[study_weekday_mon0(self.due, UTC)?] >= 1.0) {
            return Ok(fixed);
        }
        let bounds = constrained_fuzz_bounds(self.interval, 1, 9_007_199_254_740_991);
        let first = bounds.lower.max(2).max(ideal - RADIUS);
        let last = bounds.upper.min(ideal + RADIUS);
        if first >= last {
            return Ok(fixed);
        }
        Ok(DuePlan::Window {
            start: offset_study_day_start(self.at, self.hour, first, UTC)?,
            end: offset_study_day_start(self.at, self.hour, last + 1, UTC)?,
        })
    }

    pub fn actual(&self, loads: &[Load]) -> KnResult<i64> {
        let DuePlan::Window { start, end } = self.plan()? else {
            return Ok(self.due);
        };
        let mut totals = [0.0; (RADIUS * 2 + 1) as usize];
        for load in loads {
            if (start..end).contains(&load.due) {
                totals[((load.due - start) / DAY_MS) as usize] += load.count as f64;
            }
        }
        let weekday = study_weekday_mon0(start, UTC)?;
        let mut minimum = f64::INFINITY;
        let mut candidates = Vec::new();
        for (offset, total) in totals
            .iter()
            .take(((end - start) / DAY_MS) as usize)
            .enumerate()
        {
            let pressure = (total + 1.0) / self.capacity[(weekday + offset) % 7];
            if pressure < minimum {
                candidates.clear();
                minimum = pressure;
            }
            if pressure == minimum {
                candidates.push(start + offset as i64 * DAY_MS);
            }
        }
        let seed = format!("{}|{}|{}|{}", self.id, self.action, self.count, self.due);
        let index = (stable_random(&seed) * candidates.len() as f64) as usize;
        Ok(candidates.get(index).copied().unwrap_or(self.due))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn example(days: i64) -> TodoDue {
        TodoDue {
            id: "测试".into(),
            action: "later".into(),
            count: 4,
            at: 4 * 3_600_000 + 8_000,
            due: days * DAY_MS + 4 * 3_600_000,
            interval: days as f64,
            hour: 4,
            fuzz: true,
            capacity: [1.0; 7],
        }
    }

    #[test]
    fn window_is_bounded_and_counts_only_other_loads_in_range() -> KnResult<()> {
        let input = example(1000);
        let start = input.due - 14 * DAY_MS;
        let end = input.due + 15 * DAY_MS;
        assert_eq!(input.plan()?, DuePlan::Window { start, end });
        let mut loads: Vec<_> = (0..28)
            .map(|day| Load {
                due: start + day * DAY_MS,
                count: 3,
            })
            .collect();
        loads.push(Load {
            due: end,
            count: 500,
        });
        loads.push(Load {
            due: start - 1,
            count: 500,
        });
        assert_eq!(input.actual(&loads)?, end - DAY_MS);
        Ok(())
    }

    #[test]
    fn fixed_short_intervals_and_easy_days_without_fuzz() -> KnResult<()> {
        let short = example(2);
        assert_eq!(short.plan()?, DuePlan::Fixed { due: short.due });
        let mut input = example(10);
        input.fuzz = false;
        assert_eq!(input.actual(&[])?, input.due);
        input.capacity[study_weekday_mon0(input.due, UTC)?] = 0.1;
        let chosen = input.actual(&[])?;
        assert_ne!(chosen, input.due);
        input.at += 30_000;
        assert_eq!(input.actual(&[])?, chosen);
        input.capacity[0] = 0.0;
        assert!(input.plan().is_err());
        Ok(())
    }
}
