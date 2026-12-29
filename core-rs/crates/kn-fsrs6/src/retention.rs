//! 留存度多维度分桶统计（时间段、难度、间隔），逐桶对齐桌面 optimizer.ts。
use kn_kernel::{RetentionBucket, RetentionDayBounds, RetentionReportOutput, RetentionRowInput};

const DAY_MS: f64 = 86_400_000.0;
const DAY_MS_I64: i64 = 86_400_000;

#[derive(Default, Clone, Copy)]
struct Counter {
    pass: u64,
    total: u64,
}

impl Counter {
    fn record(&mut self, pass: bool) {
        self.total += 1;
        if pass {
            self.pass += 1;
        }
    }

    fn into_bucket(self, key: &str) -> RetentionBucket {
        RetentionBucket {
            key: key.to_string(),
            pass: self.pass,
            total: self.total,
            rate: if self.total > 0 {
                Some(self.pass as f64 / self.total as f64)
            } else {
                None
            },
        }
    }
}

pub fn compute_retention_report(
    rows: &[RetentionRowInput],
    now_ms: i64,
    bounds: RetentionDayBounds,
) -> RetentionReportOutput {
    let mut overall = Counter::default();
    let mut today = Counter::default();
    let mut yesterday = Counter::default();
    let mut last_week = Counter::default();
    let mut last_month = Counter::default();
    let mut last_year = Counter::default();
    let mut hard = Counter::default();
    let mut easy = Counter::default();
    let mut young = Counter::default();
    let mut mature = Counter::default();

    let month_start = now_ms - 30 * DAY_MS_I64;
    let year_start = now_ms - 365 * DAY_MS_I64;

    for row in rows {
        let interval = row.anki_last_ivl.unwrap_or(0.0);
        let eligible = match row.last_review_ms {
            Some(last) if last != 0 => row.at - last >= DAY_MS_I64,
            _ => row.anki_type == Some(1) || interval >= 1.0 || interval <= -86_400.0,
        };
        if !eligible {
            continue;
        }
        let pass = row.rating > 1;
        overall.record(pass);

        if row.at >= bounds.today_start && row.at < bounds.tomorrow_start {
            today.record(pass);
        }
        if row.at >= bounds.yesterday_start && row.at < bounds.today_start {
            yesterday.record(pass);
        }
        if row.at >= bounds.last_week_start && row.at < bounds.last_week_end {
            last_week.record(pass);
        }
        if row.at >= month_start && row.at < now_ms {
            last_month.record(pass);
        }
        if row.at >= year_start && row.at < now_ms {
            last_year.record(pass);
        }

        if let Some(d) = row.difficulty {
            if d.is_finite() && d > 0.0 {
                if d > 5.0 {
                    hard.record(pass);
                } else {
                    easy.record(pass);
                }
            }
        }

        let elapsed = match row.last_review_ms {
            Some(last) if last != 0 => (row.at - last) as f64 / DAY_MS,
            _ => match row.anki_last_ivl {
                Some(ivl) if ivl.is_finite() => {
                    if ivl < 0.0 {
                        -ivl / 86_400.0
                    } else {
                        ivl
                    }
                }
                _ => f64::NAN,
            },
        };
        if elapsed.is_finite() && elapsed > 0.0 {
            if elapsed < 21.0 {
                young.record(pass);
            } else {
                mature.record(pass);
            }
        }
    }

    RetentionReportOutput {
        overall: overall.into_bucket("all"),
        periods: vec![
            today.into_bucket("today"),
            yesterday.into_bucket("yesterday"),
            last_week.into_bucket("lastWeek"),
            last_month.into_bucket("lastMonth"),
            last_year.into_bucket("lastYear"),
        ],
        hard: hard.into_bucket("hard"),
        easy: easy.into_bucket("easy"),
        young: young.into_bucket("young"),
        mature: mature.into_bucket("mature"),
    }
}
