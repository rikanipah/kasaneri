use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;

#[derive(Default, Serialize)]
#[serde(rename_all = "kebab-case")]
struct Reasons {
    history_gap: u64,
    missing_fast: u64,
    invalid_state: u64,
    invalid_interval: u64,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Counts {
    participating: u64,
    earlier: u64,
    later: u64,
    unchanged: u64,
    newly_due: u64,
    skipped: u64,
    reasons: Reasons,
}

#[derive(Serialize)]
struct Deck {
    #[serde(rename = "deckId")]
    id: String,
    #[serde(flatten)]
    counts: Counts,
}

/// The input stream must contain only the first row for each card ID.
pub(super) struct Summary {
    today: i64,
    tomorrow: i64,
    total: Counts,
    decks: HashMap<String, Counts>,
}

impl Summary {
    /// Both boundaries are local study-day starts in milliseconds.
    pub(super) fn new(today: i64, tomorrow: i64, scope: &[String]) -> Self {
        let mut summary = Self {
            today,
            tomorrow,
            total: Counts::default(),
            decks: HashMap::new(),
        };
        for id in scope {
            // ECMAScript trim includes BOM and excludes NEXT LINE.
            if !id
                .trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
                .is_empty()
            {
                summary.decks.entry(id.clone()).or_default();
            }
        }
        summary
    }

    fn update(&mut self, deck: &str, apply: impl Fn(&mut Counts)) {
        apply(&mut self.total);
        if let Some(counts) = self.decks.get_mut(deck) {
            apply(counts);
        } else {
            let mut counts = Counts::default();
            apply(&mut counts);
            self.decks.insert(deck.to_owned(), counts);
        }
    }

    /// Pass day_start_ms for both due dates using the same hour and zone as today.
    pub(super) fn planned(&mut self, deck: &str, before: i64, after: i64) {
        let newly_due = before >= self.tomorrow && after <= self.today;
        self.update(deck, |counts| {
            counts.participating += 1;
            match before.cmp(&after) {
                std::cmp::Ordering::Less => counts.later += 1,
                std::cmp::Ordering::Greater => counts.earlier += 1,
                std::cmp::Ordering::Equal => counts.unchanged += 1,
            }
            if newly_due {
                counts.newly_due += 1;
            }
        });
    }

    pub(super) fn skipped(&mut self, deck: &str, reason: &str) {
        self.update(deck, |counts| {
            counts.skipped += 1;
            let reasons = &mut counts.reasons;
            match reason {
                "history-gap" => reasons.history_gap += 1,
                "missing-fast" => reasons.missing_fast += 1,
                "invalid-state" => reasons.invalid_state += 1,
                "invalid-interval" => reasons.invalid_interval += 1,
                _ => debug_assert!(false, "unknown RescheduleSkipReason: {reason}"),
            }
        });
    }

    pub(super) fn finish(self) -> Value {
        let mut decks: Vec<_> = self
            .decks
            .into_iter()
            .map(|(id, counts)| Deck { id, counts })
            .collect();
        // Array.sort() compares UTF-16 code units.
        decks.sort_unstable_by(|a, b| a.id.encode_utf16().cmp(b.id.encode_utf16()));
        json!({ "deckCount": decks.len(), "total": self.total, "decks": decks })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_scope_and_empty_decks() {
        let zero = json!({
            "participating":0, "earlier":0, "later":0, "unchanged":0, "newlyDue":0, "skipped":0,
            "reasons":{"history-gap":0,"missing-fast":0,"invalid-state":0,"invalid-interval":0}
        });
        assert_eq!(
            Summary::new(0, 1, &[]).finish(),
            json!({"deckCount":0,"total":zero,"decks":[]})
        );
        let scope = ["", " \u{feff}", " a ", " a ", "\u{e000}", "\u{10000}"].map(String::from);
        let result = Summary::new(0, 1, &scope).finish();
        assert_eq!(result["deckCount"], 3);
        for (i, id) in [" a ", "\u{10000}", "\u{e000}"].iter().enumerate() {
            let mut expected = zero.clone();
            expected["deckId"] = json!(id);
            assert_eq!(result["decks"][i], expected);
        }
    }

    #[test]
    fn study_day_boundaries_and_directions() {
        let mut s = Summary::new(0, 23, &[]);
        s.planned("a", 23, 0);
        s.planned("a", 47, -24);
        s.planned("a", 0, -24);
        s.planned("b", 47, 23);
        s.planned("b", 0, 23);
        s.planned("b", 23, 23);
        let result = s.finish();
        assert_eq!(
            result["total"],
            json!({
                "participating":6, "earlier":4, "later":1, "unchanged":1, "newlyDue":2, "skipped":0,
                "reasons":{"history-gap":0,"missing-fast":0,"invalid-state":0,"invalid-interval":0}
            })
        );
        assert_eq!(result["decks"][0]["newlyDue"], 2);
        assert_eq!(result["decks"][1]["newlyDue"], 0);
    }

    #[test]
    fn skipped_rows_count_by_reason_even_outside_scope() {
        let mut s = Summary::new(0, 1, &["a".into()]);
        s.planned("a", 0, 0);
        for reason in [
            "history-gap",
            "missing-fast",
            "invalid-state",
            "invalid-interval",
        ] {
            s.skipped("a", reason);
        }
        s.skipped("", "invalid-state");
        let result = s.finish();
        assert_eq!(result["deckCount"], 2);
        assert_eq!(result["total"]["participating"], 1);
        assert_eq!(result["total"]["skipped"], 5);
        assert_eq!(
            result["total"]["reasons"],
            json!({"history-gap":1,"missing-fast":1,"invalid-state":2,"invalid-interval":1})
        );
        assert_eq!(result["decks"][0]["deckId"], "");
        assert_eq!(result["decks"][1]["skipped"], 4);
        assert_eq!(result["decks"][1]["reasons"]["invalid-state"], 1);
    }
}
