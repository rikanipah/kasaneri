//! 牌组设置同步接收与裁决纯计划，不访问数据库。
use super::plan::{
    capture, forget, parse_state, pending, pending_objects, plan_arg_error, save, PendingObject,
    State,
};
use super::rules::{
    batch_error, checked, detected_opt, invalid, safe_int, Conflict, Snap, MAX_ITEMS,
};
use super::token::{address, assert_compatible_weights, required_ancestors, token};
use crate::mobile_setting_sync::state::merge_ancestors;
use kn_kernel::KnResult;
use serde_json::{json, Value};
use std::collections::HashSet;

pub(crate) fn plan_receive_state(
    state: &mut State,
    items: &Value,
    peer: &str,
    preferred: Option<&str>,
) -> KnResult<Value> {
    let items = items.as_array().ok_or_else(batch_error)?;
    if items.len() > MAX_ITEMS {
        return Err(batch_error());
    }
    let mut incoming: Vec<Snap> = Vec::new();
    let mut keys: HashSet<String> = HashSet::new();
    let mut rejected = 0usize;
    for item in items {
        match checked(item) {
            Ok(snap) => {
                if !keys.insert(snap.key.clone()) {
                    return Err(batch_error());
                }
                incoming.push(snap);
            }
            Err(_) => rejected += 1,
        }
    }
    let mut applied: Vec<String> = Vec::new();
    let mut conflicts: Vec<Value> = Vec::new();
    let mut skipped = 0usize;
    for remote in incoming {
        let id = remote.deck_id().to_owned();
        if !state.live(&id) {
            skipped += 1;
            continue;
        }
        let rid = remote.version();
        let Some(local) = capture(state, &id, preferred)? else {
            save(state, &id, &remote, true)?;
            applied.push(remote.key.clone());
            continue;
        };
        let lid = local.version();
        if local.ancestors.contains(&rid) || lid == rid {
            skipped += 1;
            continue;
        }
        let disputes = pending(state, &id)?;
        if disputes.iter().any(|d| d.remote.ancestors.contains(&rid)) {
            skipped += 1;
            continue;
        }
        for item in &disputes {
            if remote.ancestors.contains(&item.remote.version()) {
                forget(state, &id, &item.remote);
            }
        }
        if remote.ancestors.contains(&lid) {
            save(state, &id, &remote, true)?;
            applied.push(remote.key.clone());
            continue;
        }
        if local.value_hash == remote.value_hash {
            let mut ancestors = merge_ancestors(&[
                std::slice::from_ref(&rid),
                &local.ancestors,
                &remote.ancestors,
            ]);
            ancestors.retain(|ancestor| ancestor != &lid);
            let next = Snap {
                ancestors,
                ..local.clone()
            };
            save(state, &id, &next, false)?;
            forget(state, &id, &remote);
            skipped += 1;
            continue;
        }
        let prior = disputes.iter().find(|item| item.remote.version() == rid);
        let mut candidates: Vec<Snap> = vec![remote.clone()];
        for item in &disputes {
            let iid = item.remote.version();
            if iid != rid && !local.ancestors.contains(&iid) && !remote.ancestors.contains(&iid) {
                candidates.push(item.remote.clone());
            }
        }
        let detected_at = prior
            .and_then(|item| detected_opt(&item.detected))
            .unwrap_or(state.now);
        let conflict = Conflict {
            key: token(&local, &candidates, &remote),
            local: local.clone(),
            remote: remote.clone(),
            peer: peer.to_owned(),
            detected_at,
        };
        state
            .writes
            .conflict_writes
            .push((address(&id, &remote), conflict.to_value()));
        conflicts.push(conflict.to_value());
    }
    if !applied.is_empty() {
        assert_compatible_weights(&state.decks, &state.fsrs_version)?;
    }
    let mut out = state.writes.to_map();
    out.insert("applied".into(), json!(applied));
    out.insert("conflicts".into(), Value::Array(conflicts));
    out.insert("skipped".into(), json!(skipped));
    out.insert("rejected".into(), json!(rejected));
    out.insert("deviceIdToPersist".into(), json!(state.device_persist));
    Ok(Value::Object(out))
}

pub(crate) fn plan_resolve_state(
    state: &mut State,
    key: &Value,
    choice: &Value,
    resolve_now: i64,
    preferred: Option<&str>,
) -> KnResult<Value> {
    let choice = choice
        .as_str()
        .filter(|value| *value == "local" || *value == "remote")
        .ok_or_else(|| invalid("设置冲突不存在或已解决。"))?;
    let key = key
        .as_str()
        .ok_or_else(|| invalid("设置冲突不存在或已解决。"))?;
    let mut selected: Option<(PendingObject, Snap, Vec<Snap>)> = None;
    for object in pending_objects(state)? {
        let candidates: Vec<Snap> = object.disputes.iter().map(|d| d.remote.clone()).collect();
        let target = object
            .disputes
            .iter()
            .find(|d| token(&object.local, &candidates, &d.remote) == key)
            .map(|d| d.remote.clone());
        if let Some(target) = target {
            selected = Some((object, target, candidates));
            break;
        }
    }
    let Some((object, target, candidates)) = selected else {
        return Err(invalid("设置冲突不存在或已解决。"));
    };
    let local = object.local;
    let id = local.deck_id().to_owned();
    let base = if choice == "local" { &local } else { &target };
    let device_id = state.resolve_device(preferred);
    let updated_at = [resolve_now, local.updated_at.saturating_add(1)]
        .into_iter()
        .chain(candidates.iter().map(|c| c.updated_at.saturating_add(1)))
        .max()
        .unwrap_or(resolve_now);
    let ancestors = required_ancestors(&local, &candidates)?;
    let next = Snap {
        key: local.key.clone(),
        value: base.value.clone(),
        updated_at,
        device_id,
        value_hash: base.value_hash.clone(),
        ancestors,
    };
    if next.ancestors.contains(&next.version()) {
        return Err(invalid("牌组设置冲突无法安全裁决，请稍后重试。"));
    }
    let apply = choice == "remote";
    save(state, &id, &next, apply)?;
    if apply {
        assert_compatible_weights(&state.decks, &state.fsrs_version)?;
    }
    for remote in &candidates {
        forget(state, &id, remote);
    }
    let mut out = state.writes.to_map();
    out.insert("resolved".into(), next.to_value());
    out.insert("deviceIdToPersist".into(), json!(state.device_persist));
    Ok(Value::Object(out))
}

pub fn plan_receive(args: &Value) -> KnResult<Value> {
    let mut state = parse_state(args)?;
    let items = args.get("items").cloned().unwrap_or(Value::Null);
    let peer = args.get("peer").and_then(Value::as_str).unwrap_or("");
    let preferred = args.get("preferredDeviceId").and_then(Value::as_str);
    plan_receive_state(&mut state, &items, peer, preferred)
}

pub fn plan_resolve(args: &Value) -> KnResult<Value> {
    let mut state = parse_state(args)?;
    let key = args.get("key").cloned().unwrap_or(Value::Null);
    let choice = args.get("choice").cloned().unwrap_or(Value::Null);
    let resolve_now = args
        .get("resolveNow")
        .and_then(safe_int)
        .ok_or_else(plan_arg_error)?;
    let preferred = args.get("preferredDeviceId").and_then(Value::as_str);
    plan_resolve_state(&mut state, &key, &choice, resolve_now, preferred)
}
