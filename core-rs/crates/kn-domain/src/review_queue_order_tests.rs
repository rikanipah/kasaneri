#![allow(clippy::field_reassign_with_default)]
use super::*;
use crate::study_day::DAY_MS;
use serde_json::json;

const NOW: i64 = 1_778_443_200_000; // 2026-05-11 04:00:00+08:00

fn tz() -> Option<TzSpec> {
    Some(TzSpec::Iana("Asia/Shanghai".to_string()))
}

fn cand(id: &str, stage: i32, deck: &str) -> ReviewQueueCandidate {
    ReviewQueueCandidate {
        id: id.to_string(),
        review_deck_id: Some(deck.to_string()),
        stage,
        due_at: NOW - 1000,
        ..Default::default()
    }
}

fn review_state(stability: f64, last_review_at: i64) -> String {
    json!({"stability": stability, "lastReviewAt": last_review_at}).to_string()
}

fn folders(items: &[(&str, Option<&str>, &str)]) -> HashMap<String, FolderProfile> {
    items
        .iter()
        .map(|(id, parent, title)| {
            (
                id.to_string(),
                FolderProfile {
                    parent_id: parent.map(str::to_string),
                    title: title.to_string(),
                },
            )
        })
        .collect()
}

fn profiles(items: &[(&str, Option<f64>, Option<f64>)]) -> HashMap<String, DeckProfile> {
    items
        .iter()
        .map(|(id, max, w20)| {
            (
                id.to_string(),
                DeckProfile {
                    maximum_interval: *max,
                    w20: *w20,
                    has_reading_override: false,
                },
            )
        })
        .collect()
}

fn order(
    settings: ReviewQueueSettings,
    folders: HashMap<String, FolderProfile>,
    profiles: HashMap<String, DeckProfile>,
    candidates: Vec<ReviewQueueCandidate>,
) -> Vec<String> {
    order_candidates(&ReviewQueueOrderInput {
        now_ms: NOW,
        tz: tz(),
        settings,
        folders,
        profiles,
        candidates,
    })
    .unwrap_or_default()
}

fn ids(v: &[&str]) -> Vec<String> {
    v.iter().map(|s| s.to_string()).collect()
}

#[test]
fn interleave_matches_ts_ratio_formula() {
    assert_eq!(
        interleave(&ids(&["r1", "r2"]), &[] as &[String]),
        ids(&["r1", "r2"])
    );
    assert_eq!(interleave(&[] as &[String], &ids(&["f1"])), ids(&["f1"]));
    assert_eq!(
        interleave(&ids(&["r0", "r1", "r2", "r3"]), &ids(&["f0", "f1"])),
        ids(&["r0", "f0", "r1", "r2", "f1", "r3"])
    );
    assert_eq!(
        interleave(&ids(&["r0"]), &ids(&["f0", "f1", "f2"])),
        ids(&["f0", "r0", "f1", "f2"])
    );
}

#[test]
fn priority_queue_absolute_first_and_stable_ties() {
    let entries = vec![
        ReviewPriorityEntry {
            id: "r-low".into(),
            priority: 1,
            path_ids: None,
            retrievability: 0.1,
        },
        ReviewPriorityEntry {
            id: "abs-b".into(),
            priority: 0,
            path_ids: None,
            retrievability: 0.8,
        },
        ReviewPriorityEntry {
            id: "abs-a".into(),
            priority: 0,
            path_ids: None,
            retrievability: 0.2,
        },
    ];
    let out = assemble_review_priority_queue(
        &entries,
        &ReviewQueueOptions {
            priority_ratio: Some(9.0),
            disperse: Some(false),
            seed: Some(2),
        },
    );
    let out_ids: Vec<&str> = out.iter().map(|e| e.id.as_str()).collect();
    assert_eq!(out_ids, vec!["abs-a", "abs-b", "r-low"]);
}

#[test]
fn priority_queue_dispersion_avoids_adjacent_same_parent() {
    let mut entries = Vec::new();
    for root in ["bookA", "bookB"] {
        for i in 1..=4 {
            entries.push(ReviewPriorityEntry {
                id: format!("{root}-{i}"),
                priority: 5,
                path_ids: Some(vec![root.into(), format!("{root}-{i}")]),
                retrievability: 0.5,
            });
        }
    }
    let out = assemble_review_priority_queue(
        &entries,
        &ReviewQueueOptions {
            disperse: Some(true),
            ..Default::default()
        },
    );
    assert_eq!(out.len(), 8);
    let root_of = |e: &ReviewPriorityEntry| {
        e.path_ids
            .as_ref()
            .and_then(|p| p.first())
            .cloned()
            .unwrap_or_default()
    };
    for pair in out.windows(2) {
        assert_ne!(root_of(&pair[0]), root_of(&pair[1]));
    }
}

#[test]
fn priority_queue_weighted_sampling_is_seeded_and_deterministic() {
    let mut entries = Vec::new();
    for i in 0..200 {
        entries.push(ReviewPriorityEntry {
            id: format!("p1-{i}"),
            priority: 1,
            path_ids: None,
            retrievability: 0.5,
        });
        entries.push(ReviewPriorityEntry {
            id: format!("p9-{i}"),
            priority: 9,
            path_ids: None,
            retrievability: 0.5,
        });
    }
    let opts = ReviewQueueOptions {
        priority_ratio: Some(9.0),
        disperse: Some(false),
        seed: Some(42),
    };
    let a = assemble_review_priority_queue(&entries, &opts);
    let b = assemble_review_priority_queue(&entries, &opts);
    assert_eq!(
        a.iter().map(|e| &e.id).collect::<Vec<_>>(),
        b.iter().map(|e| &e.id).collect::<Vec<_>>()
    );
    let p1 = a[..100].iter().filter(|e| e.priority == 1).count();
    let p9 = a[..100].iter().filter(|e| e.priority == 9).count();
    assert!(p1 > p9 * 4, "p1={p1} p9={p9}");
    let c = assemble_review_priority_queue(
        &entries,
        &ReviewQueueOptions {
            seed: Some(43),
            ..opts
        },
    );
    assert_ne!(
        a.iter().map(|e| &e.id).collect::<Vec<_>>(),
        c.iter().map(|e| &e.id).collect::<Vec<_>>()
    );
}

#[test]
fn order_groups_and_default_mixed_interleave() {
    let mut rev = cand("rev1", 2, "d");
    rev.state = Some(review_state(5.0, NOW));
    let mut inter = cand("inter1", 3, "d");
    inter.day_learning = Some(1);
    let out = order(
        ReviewQueueSettings::default(),
        folders(&[("d", None, "D")]),
        profiles(&[("d", Some(36500.0), None)]),
        vec![cand("new1", 0, "d"), cand("learn1", 1, "d"), inter, rev],
    );
    assert_eq!(out, ids(&["learn1", "rev1", "new1", "inter1"]));
}

#[test]
fn order_interday_mix_before_after_mixed() {
    let mut r1 = cand("r1", 2, "d");
    r1.state = Some(review_state(5.0, NOW));
    let mut r2 = cand("r2", 2, "d");
    r2.state = Some(review_state(5.0, NOW));
    let mut i1 = cand("i1", 1, "d");
    i1.day_learning = Some(1);
    let base = || vec![r1.clone(), r2.clone(), i1.clone()];
    let run = |mix: &str| {
        let mut settings = ReviewQueueSettings::default();
        settings.interday_learning_mix = Some(mix.to_string());
        settings.new_review_order = Some("reviewFirst".to_string());
        order(
            settings,
            folders(&[("d", None, "D")]),
            profiles(&[("d", Some(36500.0), None)]),
            base(),
        )
    };
    assert_eq!(run("before"), ids(&["i1", "r1", "r2"]));
    assert_eq!(run("after"), ids(&["r1", "r2", "i1"]));
    assert_eq!(run("mixed"), ids(&["r1", "i1", "r2"]));
}

#[test]
fn order_new_review_modes() {
    let mut rev = cand("rev", 2, "d");
    rev.state = Some(review_state(5.0, NOW));
    let run = |mode: &str| {
        let mut settings = ReviewQueueSettings::default();
        settings.new_review_order = Some(mode.to_string());
        order(
            settings,
            folders(&[("d", None, "D")]),
            profiles(&[("d", Some(36500.0), None)]),
            vec![cand("fresh", 0, "d"), rev.clone(), cand("learn", 1, "d")],
        )
    };
    assert_eq!(run("newFirst"), ids(&["learn", "fresh", "rev"]));
    assert_eq!(run("reviewFirst"), ids(&["learn", "rev", "fresh"]));
}

#[test]
fn order_review_due_and_deck_paths() {
    let fs = folders(&[
        ("root", None, "Root"),
        ("a", Some("root"), "A"),
        ("b", Some("root"), "B"),
    ]);
    let ps = profiles(&[("a", Some(36500.0), None), ("b", Some(36500.0), None)]);
    let mut c1 = cand("x", 2, "b");
    c1.due_at = NOW - 10;
    c1.state = Some(review_state(5.0, NOW));
    let mut c2 = cand("y", 2, "a");
    c2.due_at = NOW - 20;
    c2.state = Some(review_state(5.0, NOW));
    let mut c3 = cand("z", 2, "a");
    c3.due_at = NOW - 10;
    c3.state = Some(review_state(5.0, NOW));
    let run = |order_key: &str| {
        let mut settings = ReviewQueueSettings::default();
        settings.review_order = Some(order_key.to_string());
        settings.new_review_order = Some("reviewFirst".to_string());
        order(
            settings,
            fs.clone(),
            ps.clone(),
            vec![c1.clone(), c2.clone(), c3.clone()],
        )
    };
    assert_eq!(run("due"), ids(&["y", "z", "x"]));
    assert_eq!(run("dueThenDeck"), ids(&["y", "z", "x"]));
    assert_eq!(run("deckThenDue"), ids(&["y", "z", "x"]));
    let mut c4 = c3.clone();
    c4.due_at = NOW - 30;
    let mut settings = ReviewQueueSettings::default();
    settings.review_order = Some("dueThenDeck".to_string());
    settings.new_review_order = Some("reviewFirst".to_string());
    let out = order(
        settings.clone(),
        fs.clone(),
        ps.clone(),
        vec![c1.clone(), c4.clone()],
    );
    assert_eq!(out, ids(&["z", "x"]));
    settings.review_order = Some("deckThenDue".to_string());
    let out = order(settings, fs.clone(), ps.clone(), vec![c1, c4]);
    assert_eq!(out, ids(&["z", "x"]));
    let mut c5 = cand("w", 2, "b");
    c5.due_at = NOW - 5;
    c5.state = Some(review_state(5.0, NOW));
    let mut s2 = ReviewQueueSettings::default();
    s2.review_order = Some("dueThenDeck".to_string());
    s2.new_review_order = Some("reviewFirst".to_string());
    let mut c6 = cand("v", 2, "a");
    c6.due_at = NOW - 5;
    c6.state = Some(review_state(5.0, NOW));
    assert_eq!(
        order(s2, fs.clone(), ps.clone(), vec![c5.clone(), c6.clone()]),
        ids(&["v", "w"])
    );
    let mut s3 = ReviewQueueSettings::default();
    s3.review_order = Some("deckThenDue".to_string());
    s3.new_review_order = Some("reviewFirst".to_string());
    assert_eq!(order(s3, fs, ps, vec![c5, c6]), ids(&["v", "w"]));
}

#[test]
fn order_review_intervals_ease_added_random() {
    let mk = |id: &str, ivl: f64, diff: f64, created: i64| {
        let mut c = cand(id, 2, "d");
        c.final_interval_days = Some(ivl);
        c.difficulty = Some(diff);
        c.created_at = Some(json!(created));
        c.state = Some(review_state(5.0, NOW));
        c
    };
    let list = vec![
        mk("a", 5.0, 1.0, 300),
        mk("b", 2.0, 3.0, 100),
        mk("c", 10.0, 2.0, 200),
    ];
    let run = |key: &str| {
        let mut s = ReviewQueueSettings::default();
        s.review_order = Some(key.to_string());
        s.new_review_order = Some("reviewFirst".to_string());
        order(
            s,
            folders(&[("d", None, "D")]),
            profiles(&[("d", Some(36500.0), None)]),
            list.clone(),
        )
    };
    assert_eq!(run("intervals"), ids(&["b", "a", "c"]));
    assert_eq!(run("intervalsDesc"), ids(&["c", "a", "b"]));
    assert_eq!(run("ease"), ids(&["b", "c", "a"]));
    assert_eq!(run("easeDesc"), ids(&["a", "c", "b"]));
    assert_eq!(run("added"), ids(&["b", "c", "a"]));
    assert_eq!(run("addedDesc"), ids(&["a", "c", "b"]));
    assert_eq!(run("random"), run("random"));
}

#[test]
fn order_relative_overdue_uses_algorithm_and_fallback() {
    let mk = |id: &str, due: i64, ivl: f64| {
        let mut c = cand(id, 2, "d");
        c.due_at = due;
        c.final_interval_days = Some(ivl);
        c.state = Some("{}".to_string());
        c
    };
    let mut s = ReviewQueueSettings::default();
    s.review_order = Some("relative".to_string());
    s.new_review_order = Some("reviewFirst".to_string());
    let out = order(
        s.clone(),
        folders(&[("d", None, "D")]),
        profiles(&[("d", Some(36500.0), None)]),
        vec![mk("young", NOW, 2.0), mk("old", NOW - 4 * DAY_MS, 2.0)],
    );
    assert_eq!(out, ids(&["old", "young"]));
    let mut layered = mk("layered", NOW, 1.0);
    layered.state = Some(
        json!({
            "stability": 5.0,
            "lastReviewAt": NOW - 4 * DAY_MS,
            "algorithmIntervalDays": 2.0,
            "algorithmRoundedDays": 2,
            "algorithmDueAt": NOW - 4 * DAY_MS,
            "finalIntervalDays": 2.0
        })
        .to_string(),
    );
    let out2 = order(
        s,
        folders(&[("d", None, "D")]),
        profiles(&[("d", Some(36500.0), None)]),
        vec![layered, mk("freshish", NOW, 2.0)],
    );
    assert_eq!(out2, ids(&["layered", "freshish"]));
}

#[test]
fn order_fresh_gather_orders_and_seed_across_study_day() {
    let fs = folders(&[
        ("root", None, "Root"),
        ("a", Some("root"), "A"),
        ("b", Some("root"), "B"),
    ]);
    let ps = profiles(&[("a", Some(36500.0), None), ("b", Some(36500.0), None)]);
    let mk = |id: &str, deck: &str, created: i64| {
        let mut c = cand(id, 0, deck);
        c.created_at = Some(json!(created));
        c
    };
    let list = vec![
        mk("x1", "b", 300),
        mk("x2", "a", 100),
        mk("x3", "b", 200),
        mk("x4", "a", 400),
    ];
    let run = |gather: &str, new_order: Option<&str>| {
        let mut s = ReviewQueueSettings::default();
        s.new_card_gather_order = Some(gather.to_string());
        s.new_order = new_order.map(str::to_string);
        s.new_review_order = Some("reviewFirst".to_string());
        s.directory_dispersion = Some(false);
        order(s, fs.clone(), ps.clone(), list.clone())
    };
    assert_eq!(run("lowest", None), ids(&["x2", "x3", "x1", "x4"]));
    assert_eq!(run("highest", None), ids(&["x4", "x1", "x3", "x2"]));
    assert_eq!(run("deck", None), ids(&["x2", "x4", "x1", "x3"]));
    let deck_random = run("deckThenRandom", None);
    let mut first: Vec<&str> = deck_random[..2].iter().map(String::as_str).collect();
    first.sort_unstable();
    assert_eq!(first, vec!["x2", "x4"]);
    let mut second: Vec<&str> = deck_random[2..].iter().map(String::as_str).collect();
    second.sort_unstable();
    assert_eq!(second, vec!["x1", "x3"]);
    let random1 = run("position", Some("random"));
    assert_eq!(random1, run("position", Some("random")));
    let random2 = run("random", None);
    assert_eq!(random1, random2);
    let prev_day = ReviewQueueOrderInput {
        now_ms: NOW - 1,
        tz: tz(),
        settings: {
            let mut s = ReviewQueueSettings::default();
            s.new_card_gather_order = Some("random".to_string());
            s.new_review_order = Some("reviewFirst".to_string());
            s
        },
        folders: fs.clone(),
        profiles: ps.clone(),
        candidates: (0..6)
            .map(|i| {
                let mut c = cand(&format!("s{i}"), 0, "a");
                c.created_at = Some(json!(i));
                c
            })
            .collect(),
    };
    let today = ReviewQueueOrderInput {
        now_ms: NOW,
        ..prev_day.clone()
    };
    let a = order_candidates(&prev_day).unwrap_or_default();
    let b = order_candidates(&today).unwrap_or_default();
    assert_eq!(a.len(), 6);
    assert_eq!(b.len(), 6);
    assert_ne!(a, b);
}
