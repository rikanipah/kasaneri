//! 牌组设置同步纯计划：导出、冲突列表与共享状态捕获，不访问数据库。
use super::rules::{
    batch_error, checked, deck_error, detected_number, invalid, is_review_deck_id, js_truthy,
    parse_conflict_row, parse_pending_row, safe_int, settings_hash, stored_overrides, DeckRow,
    PendingRow, Snap, KEY_PREFIX, META_PREFIX, RESET_PREFIX, WAIT_PREFIX,
};
use super::token::{address, assert_compatible_weights, token};
use crate::mobile_setting_sync::state::merge_ancestors;
use crate::mobile_settings::version_helpers as v;
use kn_kernel::{KnError, KnResult};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};

pub(crate) struct DeckWrite {
    pub id: String,
    pub value: Value,
    pub updated_at: i64,
}

impl DeckWrite {
    fn to_value(&self) -> Value {
        json!({"id":self.id,"value":self.value,"updatedAt":self.updated_at})
    }
}

#[derive(Default)]
pub(crate) struct Writes {
    pub meta: Vec<Snap>,
    pub reset_deletes: Vec<String>,
    pub deck: Vec<DeckWrite>,
    pub conflict_writes: Vec<(String, Value)>,
    pub conflict_deletes: Vec<String>,
}

impl Writes {
    pub(super) fn to_map(&self) -> Map<String, Value> {
        let mut map = Map::new();
        map.insert(
            "metaWrites".into(),
            Value::Array(self.meta.iter().map(Snap::to_value).collect()),
        );
        map.insert("resetDeletes".into(), json!(self.reset_deletes));
        map.insert(
            "deckWrites".into(),
            Value::Array(self.deck.iter().map(DeckWrite::to_value).collect()),
        );
        map.insert(
            "conflictWrites".into(),
            Value::Array(
                self.conflict_writes
                    .iter()
                    .map(|(key, value)| json!({"key":key,"value":value}))
                    .collect(),
            ),
        );
        map.insert("conflictDeletes".into(), json!(self.conflict_deletes));
        map
    }
}

pub(crate) struct State {
    pub ascending: bool,
    pub decks: Vec<DeckRow>,
    pub deck_index: HashMap<String, usize>,
    pub meta: HashMap<String, String>,
    pub resets: HashMap<String, String>,
    pub conflicts: Vec<(String, String)>,
    pub existing_device: String,
    pub device_persist: Option<String>,
    pub now: i64,
    pub fsrs_version: String,
    pub writes: Writes,
}

impl State {
    pub fn live(&self, id: &str) -> bool {
        self.ascending && is_review_deck_id(id) && self.deck_index.contains_key(id)
    }
    pub(super) fn resolve_device(&mut self, preferred: Option<&str>) -> String {
        let candidate: String = preferred.unwrap_or("").trim().chars().take(128).collect();
        let existing = self.existing_device.trim().to_owned();
        if !candidate.is_empty() {
            if existing.is_empty() {
                self.existing_device = candidate.clone();
                self.device_persist = Some(candidate.clone());
            }
            return candidate;
        }
        if !existing.is_empty() {
            return existing;
        }
        let created = uuid::Uuid::new_v4().simple().to_string();
        self.existing_device = created.clone();
        self.device_persist = Some(created.clone());
        created
    }
}

pub(super) struct Dispute {
    pub(super) remote: Snap,
    pub(super) peer: String,
    pub(super) detected: Value,
}

pub(super) struct PendingObject {
    pub(super) local: Snap,
    pub(super) disputes: Vec<Dispute>,
    pub(super) deck_title: String,
}

pub(super) fn plan_arg_error() -> KnError {
    invalid("牌组同步计划参数无效")
}

fn parse_decks(args: &Value) -> KnResult<(Vec<DeckRow>, String)> {
    let items = args
        .get("decks")
        .and_then(Value::as_array)
        .ok_or_else(plan_arg_error)?;
    let mut decks = Vec::with_capacity(items.len());
    for item in items {
        let id = item
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(plan_arg_error)?
            .to_owned();
        let parent_id = item
            .get("parentId")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let title = item.get("title").and_then(Value::as_str).map(str::to_owned);
        let overrides = item
            .get("overrides")
            .and_then(Value::as_str)
            .map(str::to_owned);
        decks.push(DeckRow {
            id,
            parent_id,
            title,
            overrides,
        });
    }
    let fsrs_version = args
        .get("fsrsVersion")
        .and_then(Value::as_str)
        .unwrap_or("FSRS-6")
        .to_owned();
    Ok((decks, fsrs_version))
}

fn parse_rows(args: &Value, field: &str) -> KnResult<Vec<(String, String)>> {
    let items = args
        .get(field)
        .and_then(Value::as_array)
        .ok_or_else(plan_arg_error)?;
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let key = item
            .get("key")
            .and_then(Value::as_str)
            .ok_or_else(plan_arg_error)?;
        let value = item
            .get("value")
            .and_then(Value::as_str)
            .ok_or_else(plan_arg_error)?;
        out.push((key.to_owned(), value.to_owned()));
    }
    Ok(out)
}

pub(super) fn parse_state(args: &Value) -> KnResult<State> {
    let ascending = args
        .get("ascendingTodoPriority")
        .and_then(Value::as_bool)
        .ok_or_else(plan_arg_error)?;
    let (decks, fsrs_version) = parse_decks(args)?;
    let deck_index = decks
        .iter()
        .enumerate()
        .map(|(i, deck)| (deck.id.clone(), i))
        .collect();
    let meta: HashMap<String, String> = parse_rows(args, "meta")?.into_iter().collect();
    let resets: HashMap<String, String> = parse_rows(args, "resets")?.into_iter().collect();
    let conflicts = parse_rows(args, "conflicts")?;
    let existing_device = args
        .get("existingDeviceId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let now = args
        .get("now")
        .and_then(safe_int)
        .ok_or_else(plan_arg_error)?;
    Ok(State {
        ascending,
        decks,
        deck_index,
        meta,
        resets,
        conflicts,
        existing_device,
        device_persist: None,
        now,
        fsrs_version,
        writes: Writes::default(),
    })
}

pub(super) fn save(state: &mut State, id: &str, snap: &Snap, apply: bool) -> KnResult<()> {
    if apply {
        if let Some(index) = state.deck_index.get(id).copied() {
            state.decks[index].overrides = if snap.value.is_null() {
                None
            } else {
                Some(v::encode(&snap.value))
            };
        }
        state.writes.deck.push(DeckWrite {
            id: id.to_owned(),
            value: snap.value.clone(),
            updated_at: snap.updated_at,
        });
    }
    let meta_key = format!("{META_PREFIX}{id}");
    state.meta.insert(meta_key, v::encode(&snap.to_value()));
    state.resets.remove(&format!("{RESET_PREFIX}{id}"));
    state.writes.meta.push(snap.clone());
    state.writes.reset_deletes.push(id.to_owned());
    Ok(())
}

pub(super) fn capture(
    state: &mut State,
    id: &str,
    preferred: Option<&str>,
) -> KnResult<Option<Snap>> {
    let overrides = state
        .deck_index
        .get(id)
        .and_then(|i| state.decks[*i].overrides.clone());
    let meta_key = format!("{META_PREFIX}{id}");
    let prev = match state.meta.get(&meta_key) {
        Some(text) => {
            let raw: Value = serde_json::from_str(text).map_err(|_| batch_error())?;
            if raw.is_null() {
                None
            } else {
                Some(checked(&raw)?)
            }
        }
        None => None,
    };
    if let Some(prev) = &prev {
        if prev.key != format!("{KEY_PREFIX}{id}") {
            return Err(deck_error());
        }
    }
    let reset_key = format!("{RESET_PREFIX}{id}");
    let has_reset = match state.resets.get(&reset_key) {
        Some(text) => {
            let raw: Value = serde_json::from_str(text).map_err(|_| batch_error())?;
            js_truthy(&raw)
        }
        None => false,
    };
    if overrides.is_none() && prev.is_none() && !has_reset {
        return Ok(None);
    }
    let value = match &overrides {
        Some(text) => match stored_overrides(text, prev.is_none())? {
            Some(value) => value,
            None => return Ok(None),
        },
        None => Value::Null,
    };
    let value_hash = settings_hash(&value);
    if let Some(prev) = &prev {
        if prev.value_hash == value_hash {
            return Ok(Some(prev.clone()));
        }
    }
    let device_id = state.resolve_device(preferred);
    let updated_at = state
        .now
        .max(prev.as_ref().map(|p| p.updated_at + 1).unwrap_or(0));
    let ancestors = match &prev {
        Some(prev) => {
            let version = prev.version();
            merge_ancestors(&[&[version], &prev.ancestors])
        }
        None => Vec::new(),
    };
    let next = Snap {
        key: format!("{KEY_PREFIX}{id}"),
        value,
        updated_at,
        device_id,
        value_hash,
        ancestors,
    };
    save(state, id, &next, false)?;
    Ok(Some(next))
}

pub(super) fn pending(state: &State, id: &str) -> KnResult<Vec<PendingRow>> {
    let prefix = format!("{WAIT_PREFIX}{}:", settings_hash(&json!(id)));
    let mut rows: Vec<(&str, &str)> = state
        .conflicts
        .iter()
        .filter(|(key, _)| key.starts_with(&prefix))
        .map(|(key, value)| (key.as_str(), value.as_str()))
        .collect();
    rows.sort_by(|a, b| a.0.cmp(b.0));
    let mut out = Vec::with_capacity(rows.len());
    for (_, raw) in rows {
        let value = parse_conflict_row(raw)?;
        out.push(parse_pending_row(&value)?);
    }
    Ok(out)
}

fn current_disputes(state: &State, id: &str, local: &Snap) -> KnResult<Vec<Dispute>> {
    let lid = local.version();
    let mut rows: Vec<Dispute> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for item in pending(state, id)? {
        let rid = item.remote.version();
        if rid == lid || local.ancestors.contains(&rid) || !seen.insert(rid.clone()) {
            continue;
        }
        rows.push(Dispute {
            remote: item.remote,
            peer: item.peer,
            detected: item.detected,
        });
    }
    let versions: Vec<String> = rows.iter().map(|row| row.remote.version()).collect();
    let mut out = Vec::new();
    for (i, row) in rows.iter().enumerate() {
        let rid = &versions[i];
        let superseded = rows
            .iter()
            .enumerate()
            .any(|(j, other)| j != i && other.remote.ancestors.contains(rid));
        if !superseded {
            out.push(Dispute {
                remote: row.remote.clone(),
                peer: row.peer.clone(),
                detected: row.detected.clone(),
            });
        }
    }
    Ok(out)
}

pub(super) fn pending_objects(state: &mut State) -> KnResult<Vec<PendingObject>> {
    let mut ids: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for (key, raw) in state.conflicts.clone() {
        if !key.starts_with(WAIT_PREFIX) {
            continue;
        }
        let value = parse_conflict_row(&raw)?;
        let obj = value.as_object().ok_or_else(batch_error)?;
        let remote = checked(obj.get("remote").ok_or_else(batch_error)?)?;
        let id = remote.deck_id().to_owned();
        if seen.insert(id.clone()) {
            ids.push(id);
        }
    }
    let mut objects = Vec::new();
    for id in ids {
        if !state.live(&id) {
            continue;
        }
        let Some(local) = capture(state, &id, None)? else {
            continue;
        };
        let disputes = current_disputes(state, &id, &local)?;
        if disputes.is_empty() {
            continue;
        }
        let deck_title = state
            .deck_index
            .get(&id)
            .and_then(|i| state.decks[*i].title.clone())
            .unwrap_or_else(|| id.clone());
        objects.push(PendingObject {
            local,
            disputes,
            deck_title,
        });
    }
    Ok(objects)
}

pub(super) fn forget(state: &mut State, id: &str, remote: &Snap) {
    state.writes.conflict_deletes.push(address(id, remote));
}

pub(crate) fn plan_export_state(state: &mut State, preferred: Option<&str>) -> KnResult<Value> {
    let mut snapshots = Vec::new();
    if state.ascending {
        let ids: Vec<String> = state
            .decks
            .iter()
            .filter(|deck| {
                deck.overrides.is_some()
                    || state
                        .meta
                        .contains_key(&format!("{META_PREFIX}{}", deck.id))
                    || state
                        .resets
                        .contains_key(&format!("{RESET_PREFIX}{}", deck.id))
            })
            .map(|deck| deck.id.clone())
            .collect();
        for id in ids {
            if !is_review_deck_id(&id) {
                continue;
            }
            if let Some(snap) = capture(state, &id, preferred)? {
                snapshots.push(snap.to_value());
            }
        }
    }
    let mut out = state.writes.to_map();
    out.insert("snapshots".into(), Value::Array(snapshots));
    out.insert("deviceIdToPersist".into(), json!(state.device_persist));
    Ok(Value::Object(out))
}

pub(crate) fn plan_list_state(state: &mut State) -> KnResult<Value> {
    let mut conflicts = Vec::new();
    if state.ascending {
        for object in pending_objects(state)? {
            let candidates: Vec<Snap> = object.disputes.iter().map(|d| d.remote.clone()).collect();
            for dispute in &object.disputes {
                conflicts.push(json!({
                    "key": token(&object.local, &candidates, &dispute.remote),
                    "local": object.local.to_value(),
                    "remote": dispute.remote.to_value(),
                    "peer": dispute.peer,
                    "detectedAt": detected_number(&dispute.detected),
                    "deckTitle": object.deck_title
                }));
            }
        }
    }
    let mut out = state.writes.to_map();
    out.insert("conflicts".into(), Value::Array(conflicts));
    out.insert("deviceIdToPersist".into(), json!(state.device_persist));
    Ok(Value::Object(out))
}

pub fn plan_export(args: &Value) -> KnResult<Value> {
    let mut state = parse_state(args)?;
    let preferred = args.get("preferredDeviceId").and_then(Value::as_str);
    plan_export_state(&mut state, preferred)
}

pub fn plan_list(args: &Value) -> KnResult<Value> {
    let mut state = parse_state(args)?;
    plan_list_state(&mut state)
}

pub fn plan_assert_weights(args: &Value) -> KnResult<Value> {
    let (decks, fsrs_version) = parse_decks(args)?;
    assert_compatible_weights(&decks, &fsrs_version)?;
    Ok(Value::Null)
}
