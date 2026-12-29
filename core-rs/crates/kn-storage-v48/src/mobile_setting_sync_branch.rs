//! 全局设置版本判定，桌面批处理和挂载库事务共用。
use crate::mobile_setting_sync as sync;
use crate::mobile_settings::invalid_msg;
use kn_kernel::KnResult;
use serde_json::{json, Value};
use sync::rules::{setting_version_id, settings_hash, should_take_remote};
use sync::state::{ancestors_of, merge_ancestors, MAX_SETTINGS_ANCESTORS};

#[derive(serde::Serialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub(crate) enum Decision {
    Skip,
    Identical,
    FastForward,
    Meta {
        snapshot: Value,
        remaining: Option<Value>,
    },
    Conflict {
        group: Value,
    },
}

/// 供桌面领域分发调用：按 op 走设置导出/冲突/裁决纯计划，版本批次请直接调用 plan_setting_versions。
pub fn plan_setting_versions_op(op: &str, args: &Value) -> KnResult<Value> {
    let mut args = args.clone();
    let obj = args
        .as_object_mut()
        .ok_or_else(|| invalid_msg("设置同步计划参数无效"))?;
    obj.insert("op".to_string(), Value::String(op.to_string()));
    plan_setting_versions(&args)
}

/// 版本批次入口：忽略调用方误带的 op，固定走版本判定。
pub fn plan_setting_batch(args: &Value) -> KnResult<Value> {
    let mut args = args.clone();
    if let Some(obj) = args.as_object_mut() {
        obj.remove("op");
    }
    plan_setting_versions(&args)
}

// 调用者已经校验快照。只传本批次涉及的同步键，不访问数据库。
// 同一入口按 args.op 分派全局设置同步的纯计划（桌面单次调用）：
// 缺省为版本判定批次；export / conflicts / resolve 分别对应导出、冲突列表与裁决。
pub fn plan_setting_versions(args: &Value) -> KnResult<Value> {
    if args.get("wholeReconcile").is_some() {
        return super::whole::plan_reconcile(args);
    }
    if args.get("whole").is_some() && args.get("rows").is_none() {
        return super::whole::plan_whole_receive(args);
    }
    match args.get("op").and_then(Value::as_str) {
        Some("export") => return super::apply::plan_export(args),
        Some("conflicts") => return super::apply::plan_conflicts(args),
        Some("resolve") => return super::apply::plan_resolve(args),
        _ => {}
    }
    plan_setting_version_batch(args)
}

fn plan_setting_version_batch(args: &Value) -> KnResult<Value> {
    let invalid = || invalid_msg("设置版本批次无效");
    let rows = args["rows"]
        .as_array()
        .filter(|rows| rows.len() <= sync::rules::SYNC_KEYS.len())
        .ok_or_else(invalid)?;
    let peer = args["peer"].as_str().ok_or_else(invalid)?;
    let now = args["now"].as_i64().ok_or_else(invalid)?;
    let mut plans = Vec::with_capacity(rows.len());
    let defaults = sync::rules::defaults()?;
    for row in rows {
        let prior = row["prior"].as_array().ok_or_else(invalid)?;
        let local = &row["local"];
        let remote = &row["remote"];
        if !local["key"].as_str().is_some_and(sync::is_sync_key) || local["key"] != remote["key"] {
            return Err(invalid());
        }
        let missing = match row.get("missingMeta") {
            None => false,
            Some(value) => value.as_bool().ok_or_else(invalid)?,
        };
        plans.push(plan_incoming(
            prior, local, remote, peer, now, missing, &defaults,
        )?);
    }
    serde_json::to_value(plans).map_err(|e| kn_kernel::KnError::Serialization(e.to_string()))
}

/// 缺少元数据不等于没有本地修改。首见的异值必须先为本机建立基线。
#[derive(serde::Serialize)]
pub(super) struct IncomingPlan {
    #[serde(flatten)]
    pub decision: Decision,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub baseline: Option<Value>,
}

pub(super) fn plan_incoming(
    prior: &[Value],
    local: &Value,
    remote: &Value,
    peer: &str,
    now: i64,
    missing: bool,
    defaults: &Value,
) -> KnResult<IncomingPlan> {
    if missing && prior.is_empty() {
        let key = local["key"]
            .as_str()
            .ok_or_else(|| invalid_msg("设置版本批次无效"))?;
        if local["valueHash"] == remote["valueHash"] {
            return Ok(IncomingPlan {
                decision: Decision::Meta {
                    snapshot: remote.clone(),
                    remaining: None,
                },
                baseline: None,
            });
        }
        if defaults
            .get(key)
            .is_some_and(|v| local["valueHash"] == settings_hash(v))
        {
            return Ok(IncomingPlan {
                decision: Decision::FastForward,
                baseline: None,
            });
        }
    }
    Ok(IncomingPlan {
        decision: decide(prior, local, remote, peer, now)?,
        baseline: missing.then(|| local.clone()),
    })
}

fn branch_id(branch: &Value) -> KnResult<String> {
    setting_version_id(&branch["remote"])
}

fn append_branch(
    prior: &[Value],
    local: &Value,
    remote: &Value,
    peer: &str,
    detected_at: i64,
) -> KnResult<Value> {
    let rid = setting_version_id(remote)?;
    let prior_match = prior
        .iter()
        .find(|b| branch_id(b).ok().as_deref() == Some(rid.as_str()));
    let mut alternatives = Vec::new();
    for item in prior {
        let bid = branch_id(item)?;
        if bid != rid && !ancestors_of(remote).contains(&bid) {
            alternatives.push(json!({"remote":item["remote"],"peer":item["peer"],"detectedAt":item["detectedAt"]}));
        }
    }
    let mut group = json!({
        "key": local["key"],
        "local": local,
        "remote": remote,
        "peer": if peer.is_empty() {
            prior_match.and_then(|b| b["peer"].as_str()).unwrap_or("").to_owned()
        } else { peer.to_owned() },
        "detectedAt": prior_match.map(|b| b["detectedAt"].clone()).unwrap_or_else(|| json!(detected_at)),
    });
    if !alternatives.is_empty() {
        group["alternatives"] = Value::Array(alternatives);
    }
    Ok(group)
}

fn remaining_group(prior: &[Value], local: &Value) -> KnResult<Option<Value>> {
    let local_ancestors = ancestors_of(local);
    let mut kept = prior.iter().filter(|item| {
        item["remote"]["valueHash"] != local["valueHash"]
            && !local_ancestors.contains(&branch_id(item).unwrap_or_default())
    });
    let Some(first) = kept.next() else {
        return Ok(None);
    };
    let rest: Vec<Value> = kept
        .map(|item| json!({"remote":item["remote"],"peer":item["peer"],"detectedAt":item["detectedAt"]}))
        .collect();
    let mut group = json!({"key":local["key"],"local":local});
    if let Some(obj) = group.as_object_mut() {
        if let Some(first_obj) = first.as_object() {
            for (k, v) in first_obj {
                obj.insert(k.clone(), v.clone());
            }
        }
    }
    if !rest.is_empty() {
        group["alternatives"] = Value::Array(rest);
    }
    Ok(Some(group))
}

pub(crate) fn decide(
    prior: &[Value],
    local: &Value,
    remote: &Value,
    peer: &str,
    now: i64,
) -> KnResult<Decision> {
    let local_id = setting_version_id(local)?;
    let rid = setting_version_id(remote)?;
    let local_ancestors = ancestors_of(local);
    let remote_ancestors = ancestors_of(remote);
    let covers_local = remote_ancestors.contains(&local_id);
    let mut pending = false;
    let mut seen = false;
    for branch in prior {
        let id = branch_id(branch)?;
        pending |= !covers_local || !remote_ancestors.contains(&id);
        seen |= ancestors_of(&branch["remote"]).contains(&rid)
            || (id == rid && settings_hash(&branch["remote"]) == settings_hash(remote));
    }
    if pending && (seen || local_id == rid || local_ancestors.contains(&rid)) {
        return Ok(Decision::Skip);
    }
    if !pending {
        if local_id == rid {
            return Ok(Decision::Identical);
        }
        if covers_local {
            return Ok(Decision::FastForward);
        }
        if local_ancestors.contains(&rid) {
            return Ok(Decision::Skip);
        }
    }
    if local["valueHash"] != remote["valueHash"] {
        return Ok(Decision::Conflict {
            group: append_branch(prior, local, remote, peer, now)?,
        });
    }
    // 未决时保留本地版本身份。否则同值并发取较新版本，将另一条来源记入祖先。
    let (mut snapshot, winner, ancestors) = if pending {
        (
            local.clone(),
            local_id,
            merge_ancestors(&[&[rid], &remote_ancestors, &local_ancestors]),
        )
    } else if should_take_remote(local, remote) {
        (
            remote.clone(),
            rid,
            merge_ancestors(&[&remote_ancestors, &[local_id], &local_ancestors]),
        )
    } else {
        (
            local.clone(),
            local_id,
            merge_ancestors(&[&local_ancestors, &[rid], &remote_ancestors]),
        )
    };
    snapshot["ancestors"] = json!(ancestors
        .into_iter()
        .filter(|id| id != &winner)
        .collect::<Vec<_>>());
    let remaining = remaining_group(prior, &snapshot)?;
    Ok(Decision::Meta {
        snapshot,
        remaining,
    })
}

pub(crate) fn selected_branch(
    group: &Value,
    selection: Option<&Value>,
) -> KnResult<(Value, Vec<Value>)> {
    let branches = sync::setting_branches(group)?;
    if branches.len() >= MAX_SETTINGS_ANCESTORS || (selection.is_none() && branches.len() > 1) {
        return Err(invalid_msg("Invalid setting selection"));
    }
    let remote = if let Some(sel) = selection {
        let sid = setting_version_id(sel)?;
        branches
            .iter()
            .find(|b| branch_id(b).map(|id| id == sid).unwrap_or(false))
            .map(|b| b["remote"].clone())
            .ok_or_else(|| invalid_msg("Invalid setting selection"))?
    } else {
        branches
            .first()
            .map(|b| b["remote"].clone())
            .ok_or_else(|| invalid_msg("Invalid setting selection"))?
    };
    let versions = branches
        .iter()
        .map(|b| b["remote"].clone())
        .collect::<Vec<_>>();
    Ok((remote, versions))
}

pub(crate) fn snapshot_for(
    key: &str,
    value: &Value,
    updated_at: i64,
    device_id: &str,
    ancestors: Vec<String>,
) -> Value {
    let digest = settings_hash(value);
    json!({"key":key,"value":value,"updatedAt":updated_at,"deviceId":device_id,
        "valueHash":digest,"ancestors":ancestors})
}

pub(crate) fn meta_only_snapshot(
    key: &str,
    value: &Value,
    meta: Option<&(i64, String, String, Vec<String>)>,
    dev: &str,
) -> Value {
    let (at, owner, ancestors) =
        meta.map(|m| (m.0, m.1.as_str(), m.3.clone()))
            .unwrap_or((1, dev, Vec::new()));
    let owner = if owner.is_empty() { dev } else { owner };
    snapshot_for(key, value, at, owner, ancestors)
}
