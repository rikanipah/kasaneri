//! FSRS-6 训练 CSV 转训练项（对齐 Anki / @open-spaced-repetition/binding 的整学习日口径）。
use std::collections::BTreeMap;

use chrono::{FixedOffset, NaiveDate, TimeZone, Utc};
use chrono_tz::Tz;
use kn_kernel::{
    Fsrs6CsvConvertInput, Fsrs6ItemsWithCardIds, Fsrs6TrainingItem, Fsrs6TrainingReview, KnError,
    KnResult, TimezoneSpec,
};

const MAX_PREFIX_REVIEWS: usize = 1024;
const HOUR_MS: i64 = 3_600_000;

enum ResolvedTz {
    Iana(Tz),
    Fixed(FixedOffset),
}

impl ResolvedTz {
    fn from_spec(spec: &TimezoneSpec) -> KnResult<Self> {
        match spec {
            TimezoneSpec::Name(name) => name
                .parse::<Tz>()
                .map(Self::Iana)
                .map_err(|_| KnError::InvalidInput(format!("无效时区名称：{name}"))),
            TimezoneSpec::OffsetMinutes(minutes) => {
                let secs = minutes
                    .checked_mul(60)
                    .ok_or_else(|| KnError::InvalidInput(format!("无效时区偏移：{minutes}")))?;
                FixedOffset::east_opt(secs)
                    .map(Self::Fixed)
                    .ok_or_else(|| KnError::InvalidInput(format!("时区偏移超出范围：{minutes}")))
            }
        }
    }

    fn study_date(&self, timestamp_ms: i64, next_day_starts_at: i32) -> KnResult<NaiveDate> {
        let shifted = timestamp_ms.saturating_sub(i64::from(next_day_starts_at) * HOUR_MS);
        let utc = Utc
            .timestamp_millis_opt(shifted)
            .single()
            .ok_or_else(|| KnError::InvalidInput(format!("无效时间戳：{timestamp_ms}")))?;
        Ok(match self {
            Self::Iana(tz) => utc.with_timezone(tz).date_naive(),
            Self::Fixed(offset) => utc.with_timezone(offset).date_naive(),
        })
    }
}

#[derive(Clone, Copy)]
struct RawReview {
    review_time: i64,
    rating: u8,
    state: u8,
}

fn slice_from_last_first_learn(entries: &[RawReview]) -> &[RawReview] {
    if entries.is_empty() {
        return &[];
    }
    let mut last_learn_start: Option<usize> = None;
    for (idx, entry) in entries.iter().enumerate().rev() {
        let is_learning = entry.state == 0 || entry.state == 1;
        if is_learning {
            last_learn_start = Some(idx);
        } else if last_learn_start.is_some() {
            break;
        }
    }
    match last_learn_start {
        Some(start) => &entries[start..],
        None => &[],
    }
}

pub fn convert_csv_to_fsrs6_items_with_card_ids(
    input: &Fsrs6CsvConvertInput,
) -> KnResult<Fsrs6ItemsWithCardIds> {
    let tz = ResolvedTz::from_spec(&input.timezone_or_offset)?;
    let csv_body = input.csv.strip_prefix('\u{feff}').unwrap_or(&input.csv);
    let mut reader = csv::ReaderBuilder::new()
        .has_headers(true)
        .flexible(true)
        .from_reader(csv_body.as_bytes());

    let mut by_card: BTreeMap<String, Vec<RawReview>> = BTreeMap::new();
    for record in reader.records() {
        let rec = record.map_err(|e| KnError::InvalidInput(format!("CSV 解析失败：{e}")))?;
        let Some(card_id) = rec.get(0) else {
            continue;
        };
        let Ok(review_time) = rec.get(1).unwrap_or("").trim().parse::<i64>() else {
            continue;
        };
        let Ok(rating) = rec.get(2).unwrap_or("").trim().parse::<u8>() else {
            continue;
        };
        let Ok(state) = rec.get(3).unwrap_or("").trim().parse::<u8>() else {
            continue;
        };
        if !(1..=4).contains(&rating) || state >= 4 {
            continue;
        }
        by_card
            .entry(card_id.to_string())
            .or_default()
            .push(RawReview {
                review_time,
                rating,
                state,
            });
    }

    let mut combined: Vec<(i64, u64, Fsrs6TrainingItem)> = Vec::new();
    let mut next_card_id: u64 = 0;

    for mut entries in by_card.into_values() {
        entries.sort_by_key(|e| e.review_time);
        let retained = slice_from_last_first_learn(&entries);
        if retained.len() < 2 {
            continue;
        }
        let capped = &retained[..retained.len().min(MAX_PREFIX_REVIEWS)];
        let mut dates = Vec::with_capacity(capped.len());
        for entry in capped {
            dates.push(tz.study_date(entry.review_time, input.next_day_starts_at)?);
        }
        let mut deltas = Vec::with_capacity(capped.len());
        deltas.push(0_u32);
        for i in 1..capped.len() {
            let days = (dates[i] - dates[i - 1]).num_days().max(0);
            let delta = u32::try_from(days).unwrap_or(u32::MAX);
            deltas.push(delta);
        }

        let mut emitted_any = false;
        let assigned_id = next_card_id;
        for idx in 1..capped.len() {
            if deltas[idx] == 0 {
                continue;
            }
            emitted_any = true;
            let reviews = (0..=idx)
                .map(|j| Fsrs6TrainingReview {
                    rating: capped[j].rating,
                    delta_t: deltas[j],
                })
                .collect();
            combined.push((
                capped[idx].review_time,
                assigned_id,
                Fsrs6TrainingItem { reviews },
            ));
        }
        if emitted_any {
            next_card_id += 1;
        }
    }

    combined.sort_by_key(|(ts, _, _)| *ts);
    let mut items = Vec::with_capacity(combined.len());
    let mut card_ids = Vec::with_capacity(combined.len());
    for (_, cid, item) in combined {
        items.push(item);
        card_ids.push(cid);
    }

    Ok(Fsrs6ItemsWithCardIds { items, card_ids })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_csv_with_reset_block_and_chronological_sort() {
        let csv = [
            "card_id,review_time,review_rating,review_state,review_duration",
            "0000000000000002,1700000000000,3,0,1000",
            "0000000000000002,1700086400000,3,2,1000",
            "0000000000000001,1700005000000,1,1,1000",
            "0000000000000001,1700005600000,3,1,1000",
            "0000000000000001,1700259200000,3,2,1000",
        ]
        .join("\n");
        let res = convert_csv_to_fsrs6_items_with_card_ids(&Fsrs6CsvConvertInput {
            csv,
            next_day_starts_at: 4,
            timezone_or_offset: TimezoneSpec::Name("Asia/Shanghai".to_string()),
        });
        assert!(res.is_ok());
        if let Ok(out) = res {
            assert_eq!(out.card_ids, vec![1, 0]);
            assert_eq!(out.items[0].reviews.len(), 2);
            assert_eq!(out.items[1].reviews.len(), 3);
            assert_eq!(out.items[1].reviews[2].delta_t, 3);
        }
    }
}
