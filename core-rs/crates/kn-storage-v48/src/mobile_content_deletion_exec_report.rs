//! 挂载端内容删除/恢复执行：接收报告与事务内执行（由 `mobile_content_deletion_exec` 拆分子模块）。
use super::*;

/// 对齐桌面 `knownHead`：只识别直接删除、单亲沿用与桌面已裁决的双亲合并/镜像头。
pub(crate) fn known_head(
    db: &Connection,
    deletion_id: &str,
    parent: &Value,
    head: &Value,
    version_hash: VersionHash,
) -> KnResult<HeadDecision> {
    let head_id = head.get("id").and_then(Value::as_str).unwrap_or_default();
    let parents: Vec<String> = head
        .get("parents")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let dual = parents.len() == 2;
    let other = if dual && head_id != deletion_id && parents.iter().any(|id| id == deletion_id) {
        let others: Vec<String> = parents
            .iter()
            .filter(|id| id.as_str() != deletion_id)
            .cloned()
            .collect();
        read_versions(db, &others)?
            .into_iter()
            .next()
            .unwrap_or(Value::Null)
    } else {
        Value::Null
    };
    let decide = |choice: Value| -> KnResult<String> {
        let plan = plan_deletion(
            "planContentDeletionHead",
            &json!({
                "deletionId": deletion_id,
                "parent": parent,
                "head": head,
                "other": other,
                "choice": choice,
            }),
            version_hash,
        )?;
        Ok(plan
            .get("decision")
            .and_then(Value::as_str)
            .unwrap_or("false")
            .to_owned())
    };
    let mut decision = decide(Value::Null)?;
    if decision == "needChoice" {
        if other.is_null() {
            return Ok(HeadDecision::False);
        }
        let choice = match inspect_edit_choice(db, parent, deletion_id, &other, head, version_hash)?
        {
            EditDecision::Local => Value::String("local".to_owned()),
            EditDecision::Mirror => Value::String("mirror".to_owned()),
            EditDecision::Reject => Value::Bool(false),
        };
        decision = decide(choice)?;
    }
    Ok(match decision.as_str() {
        "true" => HeadDecision::True,
        "mirror" => HeadDecision::Mirror,
        _ => HeadDecision::False,
    })
}

// ---------- 删除/恢复接收入口 ----------

pub(crate) struct Report {
    node_id: String,
    deletion_id: String,
    status: String,
    head_id: Value,
    moved: Option<Value>,
    changed: bool,
    editing: bool,
    edit_mirror_id: Option<String>,
    history_digest: Option<String>,
    reason: Option<String>,
}

impl Report {
    pub(crate) fn new(node_id: &str, deletion_id: &str) -> Self {
        Self {
            node_id: node_id.to_owned(),
            deletion_id: deletion_id.to_owned(),
            status: "pending".to_owned(),
            head_id: Value::Null,
            moved: None,
            changed: false,
            editing: false,
            edit_mirror_id: None,
            history_digest: None,
            reason: None,
        }
    }

    pub(crate) fn to_json(&self) -> Value {
        let mut receipt = Map::new();
        receipt.insert("nodeId".to_owned(), Value::String(self.node_id.clone()));
        receipt.insert(
            "deletionId".to_owned(),
            Value::String(self.deletion_id.clone()),
        );
        receipt.insert("status".to_owned(), Value::String(self.status.clone()));
        receipt.insert("headId".to_owned(), self.head_id.clone());
        if let Some(moved) = &self.moved {
            receipt.insert("moved".to_owned(), moved.clone());
        }
        let mut out = Map::new();
        out.insert("receipt".to_owned(), Value::Object(receipt));
        out.insert("changed".to_owned(), Value::Bool(self.changed));
        out.insert("editing".to_owned(), Value::Bool(self.editing));
        if let Some(edit_mirror_id) = &self.edit_mirror_id {
            out.insert(
                "editMirrorId".to_owned(),
                Value::String(edit_mirror_id.clone()),
            );
        }
        if let Some(digest) = &self.history_digest {
            out.insert("historyDigest".to_owned(), Value::String(digest.clone()));
        }
        if let Some(reason) = &self.reason {
            out.insert("reason".to_owned(), Value::String(reason.clone()));
        }
        Value::Object(out)
    }
}

/// 挂载端删除/恢复请求执行：对齐桌面 `receiveDeletion` / `applyDeletion`。
pub(crate) fn apply_in_tx(
    db: &Connection,
    deletion: &Value,
    restore: bool,
    history_digest: Option<&str>,
    protected_ids: &[String],
    version_hash: VersionHash,
) -> KnResult<Value> {
    let node_id = deletion
        .get("nodeId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let deletion_id = deletion
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let editing = protected_ids.iter().any(|id| id == node_id);
    let mut report = Report::new(node_id, deletion_id);

    let history_status = deletion_history_status(db, node_id, history_digest, version_hash)?;
    if history_status != "ok" {
        report.reason = Some(history_status);
        return Ok(report.to_json());
    }
    if let Some(digest) = history_digest {
        report.history_digest = Some(digest.to_owned());
        if editing {
            report.editing = true;
            report.reason = Some("editing".to_owned());
            return Ok(report.to_json());
        }
    }
    let parent_ids: Vec<String> = deletion
        .get("parents")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let parent = read_versions(db, &parent_ids)?
        .into_iter()
        .next()
        .unwrap_or(Value::Null);
    let parent_value = parent.get("value").cloned().unwrap_or(Value::Null);
    if !js_truthy(&parent_value)
        || parent.get("nodeId").and_then(Value::as_str) != Some(node_id)
        || parent_value.get("kind").and_then(Value::as_str) == Some("folder")
    {
        return Ok(report.to_json());
    }
    validate_content_version(&parent)?;
    let parent_parents = parent.get("parents").cloned().unwrap_or_else(|| json!([]));
    let parent_id = parent.get("id").and_then(Value::as_str).unwrap_or_default();
    let candidates_list = candidates(version_hash, node_id, &parent_parents, &parent_value)?;
    if !candidates_list.iter().any(|id| id == parent_id) {
        return Ok(report.to_json());
    }
    let before = node_state(db, node_id)?;
    if before == "missing" || before == "folder" || !intact_images(db, &parent_value, version_hash)?
    {
        return Ok(report.to_json());
    }
    if restore {
        if read_versions(db, &[deletion_id.to_owned()])?.is_empty() {
            return Ok(report.to_json());
        }
    } else {
        receive_versions(db, std::slice::from_ref(deletion), version_hash)?;
    }
    capture_if_dirty(db, node_id, version_hash)?;
    let (heads, missing) = inspect_versions(db, node_id, version_hash)?;
    if !missing.is_empty() || heads.is_empty() {
        return Ok(report.to_json());
    }
    if heads.len() > 1 {
        report.status = "conflict".to_owned();
        report.reason = Some("content_fork".to_owned());
        return Ok(report.to_json());
    }
    let mut head = heads[0].clone();
    let head_value = head.get("value").cloned().unwrap_or(Value::Null);
    let mut head_id = head
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let head_parents: Vec<String> = head
        .get("parents")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    if head_value.is_null() && head_parents.len() == 1 && head_parents[0] == deletion_id {
        // 两次连续删除的拓扑不足以证明用户选择。只回报本机裁决，绝不借重试应用第二个删除。
        let moved = if before == "deleted" {
            confirmed_children(db, deletion, &head, version_hash)?
        } else {
            None
        };
        match moved {
            Some(moved) => {
                report.status = "applied".to_owned();
                report.head_id = Value::String(head_id);
                report.moved = Some(moved);
            }
            None => report.status = "conflict".to_owned(),
        }
        return Ok(report.to_json());
    }
    if head_id == deletion_id && restore {
        let local_id = if before == "deleted" {
            local_version(db, node_id)?
                .and_then(|version| version.get("id").and_then(Value::as_str).map(str::to_owned))
        } else {
            None
        };
        let plan = plan_deletion(
            "planContentDeletionRestore",
            &json!({
                "nodeId": node_id,
                "deletionId": deletion_id,
                "parent": parent,
                "before": before,
                "localId": local_id.map_or(Value::Null, Value::String),
                "editing": editing,
                "now": now_ms(),
            }),
            version_hash,
        )?;
        let action = plan
            .get("action")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if action == "editing" {
            report.editing = true;
            report.reason = Some("editing".to_owned());
            return Ok(report.to_json());
        }
        let planned_head = plan.get("head").filter(|value| value.is_object()).cloned();
        if action != "create" {
            return Ok(report.to_json());
        }
        let Some(planned_head) = planned_head else {
            return Ok(report.to_json());
        };
        head = planned_head;
        head_id = head
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        receive_versions(db, std::slice::from_ref(&head), version_hash)?;
    }
    // 只确认原删除、直接恢复或桌面已裁决的双亲版本。其他更长的链留给完整同步。
    let known = known_head(db, deletion_id, &parent, &head, version_hash)?;
    if known != HeadDecision::True {
        report.status = "conflict".to_owned();
        // 仅供其他设备核对已有裁决。未在本机选择的头不触发应用，也不单独确认删除。
        if known == HeadDecision::Mirror && !editing {
            let head_value_now = head.get("value").cloned().unwrap_or(Value::Null);
            let local_matches = local_version(db, node_id)?
                .and_then(|version| version.get("id").and_then(Value::as_str).map(str::to_owned))
                .as_deref()
                == Some(head_id.as_str());
            let expected_state = if js_truthy(&head_value_now) {
                "live"
            } else {
                "deleted"
            };
            if local_matches && node_state(db, node_id)? == expected_state {
                report.edit_mirror_id = Some(head_id.clone());
            }
        }
        return Ok(report.to_json());
    }
    let mut degraded = Vec::new();
    let outcome = apply_node(db, node_id, version_hash, editing, &mut degraded)?;
    let history_ok = outcome.result.get("reason").and_then(Value::as_str) != Some("deletion");
    if !degraded.is_empty() {
        return Err(invalid(&format!(
            "当前版本暂不支持处理该删除或恢复组合（{}）。",
            degraded.join("、")
        )));
    }
    let result = outcome.result;
    let status = result
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let head_value_now = head.get("value").cloned().unwrap_or(Value::Null);
    if status == "pending" {
        let reason = result
            .get("reason")
            .and_then(Value::as_str)
            .unwrap_or_default();
        report.editing = reason == "editing";
        if reason == "editing" {
            report.reason = Some("editing".to_owned());
        } else if reason == "children" {
            report.reason = Some("children".to_owned());
        }
        // 子卡移位和旧端编辑锁会延后应用。普通队列重试也必须满足原来的历史条件。
        if history_ok && !js_truthy(&head_value_now) {
            let mut guard = Map::new();
            guard.insert("head".to_owned(), Value::String(head_id.clone()));
            if let Some(digest) = history_digest {
                guard.insert("digest".to_owned(), Value::String(digest.to_owned()));
            }
            set_setting_value(
                db,
                &format!("syncDeletionGuard:{node_id}"),
                &Value::Object(guard),
            )?;
        }
    }
    if status == "conflict" {
        report.status = "conflict".to_owned();
        report.reason = Some("content_fork".to_owned());
    }
    if status == "applied" || status == "current" {
        report.changed = status == "applied";
        let version_matches =
            result.get("versionId").and_then(Value::as_str) == Some(head_id.as_str());
        let local_matches = local_version(db, node_id)?
            .and_then(|version| version.get("id").and_then(Value::as_str).map(str::to_owned))
            .as_deref()
            == Some(head_id.as_str());
        let expected_state = if js_truthy(&head_value_now) {
            "live"
        } else {
            "deleted"
        };
        if version_matches && local_matches && node_state(db, node_id)? == expected_state {
            report.status = "applied".to_owned();
            report.head_id = Value::String(head_id);
        }
    }
    Ok(report.to_json())
}
