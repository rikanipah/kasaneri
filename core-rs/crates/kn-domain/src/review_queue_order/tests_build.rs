#![allow(clippy::field_reassign_with_default)]
use super::*;
use crate::quota::QuotaDeckNode;
use crate::study_day::DAY_MS;

const NOW: i64 = 1_778_443_200_000;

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
    serde_json::json!({"stability": stability, "lastReviewAt": last_review_at}).to_string()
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

fn quota_input(
    global_new: Option<i64>,
    global_review: Option<i64>,
    ignore: bool,
) -> ComputeDailySlotsInput {
    ComputeDailySlotsInput {
        now_ms: NOW,
        day_start_hour: 4,
        tz: tz(),
        today_extra_day: 0,
        today_extra_new: 0,
        today_extra_review: 0,
        ignore_review_limit: ignore,
        mode: "cards".to_string(),
        global_new_per_day: global_new,
        global_review_per_day: global_review,
        global_reading_per_day: None,
        decks: vec![
            QuotaDeckNode {
                id: "root".into(),
                parent_id: None,
                new_per_day: Some(5),
                review_per_day: Some(10),
                reading_per_day: None,
                has_reading_override: false,
            },
            QuotaDeckNode {
                id: "child".into(),
                parent_id: Some("root".into()),
                new_per_day: Some(5),
                review_per_day: Some(10),
                reading_per_day: None,
                has_reading_override: false,
            },
        ],
        card_usage: vec![],
        reading_pushes: vec![],
    }
}

fn unlimited_quota() -> ComputeDailySlotsInput {
    let mut q = quota_input(None, None, false);
    for deck in &mut q.decks {
        deck.new_per_day = None;
        deck.review_per_day = None;
    }
    q
}

fn build(
    settings: ReviewQueueSettings,
    quota: ComputeDailySlotsInput,
    active_folder: Option<&str>,
    candidates: Vec<ReviewQueueCandidate>,
    missing: Vec<ReviewQueueCandidate>,
    edges: Vec<PrereqEdge>,
) -> Vec<String> {
    build_queue(&BuildQueueInput {
        now_ms: NOW,
        tz: tz(),
        settings,
        folders: folders(&[("root", None, "Root"), ("child", Some("root"), "Child")]),
        profiles: profiles(&[
            ("root", Some(36500.0), None),
            ("child", Some(36500.0), None),
        ]),
        active_folder_id: active_folder.map(str::to_string),
        active_mode: Some("cards".to_string()),
        quota,
        candidates,
        missing_prerequisites: missing,
        edges,
    })
    .unwrap_or_default()
}

#[test]
fn build_queue_empty() {
    let out = build(
        ReviewQueueSettings::default(),
        quota_input(None, None, false),
        None,
        Vec::new(),
        Vec::new(),
        Vec::new(),
    );
    assert!(out.is_empty());
}

#[test]
fn build_queue_quota_global_and_active_folder_chain() {
    let list: Vec<ReviewQueueCandidate> = (0..4)
        .map(|i| {
            let mut c = cand(&format!("n{i}"), 0, "child");
            c.due_at = NOW - 100 + i;
            c
        })
        .collect();
    let out = build(
        ReviewQueueSettings::default(),
        quota_input(Some(2), Some(10), false),
        None,
        list.clone(),
        Vec::new(),
        Vec::new(),
    );
    assert_eq!(out, ids(&["n0", "n1"]));
    let out = build(
        ReviewQueueSettings::default(),
        quota_input(Some(2), Some(10), false),
        Some("child"),
        list.clone(),
        Vec::new(),
        Vec::new(),
    );
    assert_eq!(out, ids(&["n0", "n1", "n2", "n3"]));
}

#[test]
fn build_queue_new_capped_by_review_limit_unless_ignored() {
    let list: Vec<ReviewQueueCandidate> = (0..4)
        .map(|i| {
            let mut c = cand(&format!("n{i}"), 0, "child");
            c.due_at = NOW - 100 + i;
            c
        })
        .collect();
    let out = build(
        ReviewQueueSettings::default(),
        quota_input(Some(5), Some(1), false),
        None,
        list.clone(),
        Vec::new(),
        Vec::new(),
    );
    assert_eq!(out, ids(&["n0"]));
    let out = build(
        ReviewQueueSettings::default(),
        quota_input(Some(5), Some(1), true),
        None,
        list,
        Vec::new(),
        Vec::new(),
    );
    assert_eq!(out.len(), 4);
}

#[test]
fn build_queue_stage_cap_depends_on_review_order() {
    let list: Vec<ReviewQueueCandidate> = (0..502)
        .map(|i| {
            let mut c = cand(&format!("r{i:04}"), 2, "child");
            c.due_at = NOW - 1000 + i as i64;
            c.state = Some(review_state(5.0, NOW));
            c
        })
        .collect();
    let mut due = ReviewQueueSettings::default();
    due.review_order = Some("due".to_string());
    let out = build(
        due,
        unlimited_quota(),
        None,
        list.clone(),
        Vec::new(),
        Vec::new(),
    );
    assert_eq!(out.len(), 500);
    let out = build(
        ReviewQueueSettings::default(),
        unlimited_quota(),
        None,
        list,
        Vec::new(),
        Vec::new(),
    );
    assert_eq!(out.len(), 502);
}

#[test]
fn build_queue_prerequisites_promote_child_and_pull_missing() {
    let mut parent = cand("parent", 2, "child");
    parent.due_at = NOW - 200;
    parent.state = Some(review_state(5.0, NOW));
    let mut child = cand("child", 2, "child");
    child.due_at = NOW - 100;
    child.state = Some(review_state(5.0, NOW));
    let edges = vec![PrereqEdge {
        prerequisite_id: "child".to_string(),
        dependent_id: "parent".to_string(),
    }];
    let mut settings = ReviewQueueSettings::default();
    settings.review_order = Some("due".to_string());
    let out = build(
        settings.clone(),
        quota_input(None, None, false),
        None,
        vec![parent.clone(), child],
        Vec::new(),
        edges.clone(),
    );
    assert_eq!(out, ids(&["child", "parent"]));
    let out = build(
        settings,
        quota_input(None, None, false),
        None,
        vec![parent],
        vec![cand("child", 2, "child")],
        edges,
    );
    assert_eq!(out, ids(&["child", "parent"]));
}

#[test]
fn order_empty_and_retrievability_ascending() {
    assert!(order(
        ReviewQueueSettings::default(),
        HashMap::new(),
        HashMap::new(),
        Vec::new()
    )
    .is_empty());
    let mut old = cand("old", 2, "d");
    old.state = Some(review_state(10.0, NOW - 5 * DAY_MS));
    let mut newer = cand("newer", 2, "d");
    newer.state = Some(review_state(10.0, NOW - DAY_MS));
    let mut s = ReviewQueueSettings::default();
    s.review_order = Some("retrievability".to_string());
    s.new_review_order = Some("reviewFirst".to_string());
    let out = order(
        s.clone(),
        folders(&[("d", None, "D")]),
        profiles(&[("d", Some(36500.0), None)]),
        vec![newer.clone(), old.clone()],
    );
    assert_eq!(out, ids(&["old", "newer"]));
    s.review_order = Some("retrievabilityDesc".to_string());
    let out = order(
        s,
        folders(&[("d", None, "D")]),
        profiles(&[("d", Some(36500.0), None)]),
        vec![newer, old],
    );
    assert_eq!(out, ids(&["newer", "old"]));
}
