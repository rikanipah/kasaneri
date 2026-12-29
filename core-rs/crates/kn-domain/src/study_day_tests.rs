use super::*;

#[test]
fn utc_cutoffs_do_not_follow_host_dst() -> KnResult<()> {
    for date in ["2026-03-08", "2026-11-01"] {
        for hour in [0, 4, 23] {
            let at = study_history_cutoff_str(date, hour, None);
            assert_eq!(at.rem_euclid(DAY_MS), i64::from(hour) * 3_600_000);
            assert_eq!(day_start_ms(at - 1, hour as u32, None)?, at - DAY_MS);
            assert_eq!(day_start_ms(at, hour as u32, None)?, at);
            assert_eq!(
                offset_study_day_start(at, hour as u32, 1, None)?,
                at + DAY_MS
            );
            assert_eq!(day_label(at, hour as u32, None)?, date);
        }
    }
    Ok(())
}

#[test]
fn shanghai_day_start_and_offset() {
    let tz = TzSpec::Iana("Asia/Shanghai".to_string());
    // 2026-05-11 03:59:59+08:00 -> 2026-05-10 19:59:59Z -> belongs to 2026-05-10 04:00+08:00
    let before_4am = DateTime::parse_from_rfc3339("2026-05-11T03:59:59+08:00")
        .map(|d| d.timestamp_millis())
        .unwrap_or(0);
    let expect_prev = DateTime::parse_from_rfc3339("2026-05-10T04:00:00+08:00")
        .map(|d| d.timestamp_millis())
        .unwrap_or(0);
    assert_eq!(
        day_start_ms(before_4am, 4, Some(&tz)).ok(),
        Some(expect_prev)
    );

    let at_4am = DateTime::parse_from_rfc3339("2026-05-11T04:00:00+08:00")
        .map(|d| d.timestamp_millis())
        .unwrap_or(0);
    assert_eq!(day_start_ms(at_4am, 4, Some(&tz)).ok(), Some(at_4am));
    assert_eq!(
        study_day_interval(before_4am, at_4am, 4, Some(&tz)).ok(),
        Some(1)
    );
}

#[test]
fn ny_dst_spring_forward_and_fall_back() {
    let tz = TzSpec::Iana("America/New_York".to_string());
    // 2026-03-08 spring forward: 02:00 EST does not exist -> resolves to 03:00 EDT (07:00Z)
    let spring_cutoff = study_history_cutoff_str("2026-03-08", 2, Some(&tz));
    let expect_spring = DateTime::parse_from_rfc3339("2026-03-08T07:00:00Z")
        .map(|d| d.timestamp_millis())
        .unwrap_or(0);
    assert_eq!(spring_cutoff, expect_spring);

    // 2026-11-01 fall back: 01:00 occurs twice -> picks earlier instant (01:00 EDT = 05:00Z)
    let fall_cutoff = study_history_cutoff_str("2026-11-01", 1, Some(&tz));
    let expect_fall = DateTime::parse_from_rfc3339("2026-11-01T05:00:00Z")
        .map(|d| d.timestamp_millis())
        .unwrap_or(0);
    assert_eq!(fall_cutoff, expect_fall);

    // Study day interval across spring forward stays exact 1 day
    let mar7 = study_history_cutoff_str("2026-03-07", 4, Some(&tz));
    let mar8 = study_history_cutoff_str("2026-03-08", 4, Some(&tz));
    assert_eq!(mar8 - mar7, 23 * 3_600_000);
    assert_eq!(study_day_interval(mar7, mar8, 4, Some(&tz)).ok(), Some(1));
    assert_eq!(
        offset_study_day_start(mar7, 4, 1, Some(&tz)).ok(),
        Some(mar8)
    );
}

#[test]
fn valid_date_rejects_overflow_and_zero_year() {
    assert!(valid_study_date("2024-02-29"));
    assert!(!valid_study_date("2025-02-29"));
    assert!(!valid_study_date("0000-01-01"));
    assert!(!valid_study_date("2026-13-01"));
}
