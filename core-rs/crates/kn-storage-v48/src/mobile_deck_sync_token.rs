//! 牌组设置同步令牌、祖先合并与权重兼容检查，与桌面逐字节一致。
use super::rules::{
    deck_error, invalid, normalize_review_overrides, settings_hash, DeckRow, Snap, WAIT_PREFIX,
};
use crate::mobile_setting_sync::rules::is_compatible_fsrs_pair;
use crate::mobile_setting_sync::state::{merge_ancestors, MAX_SETTINGS_ANCESTORS};
use kn_kernel::KnResult;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

fn utf16_key(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

/// 牌组冲突令牌：单候选 [key, localVersion, id]；多候选 [key, localVersion, sortedIds, targetVersion]。
pub(crate) fn token(local: &Snap, candidates: &[Snap], target: &Snap) -> String {
    let mut ids: Vec<String> = Vec::new();
    for candidate in candidates {
        let id = candidate.version();
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    ids.sort_by_key(|a| utf16_key(a));
    let payload = if ids.len() == 1 {
        json!([local.key, local.version(), ids[0]])
    } else {
        json!([local.key, local.version(), ids, target.version()])
    };
    format!("deckChoice:{}", settings_hash(&payload))
}

pub(crate) fn required_ancestors(local: &Snap, candidates: &[Snap]) -> KnResult<Vec<String>> {
    let mut required = vec![local.version()];
    for candidate in candidates {
        let id = candidate.version();
        if !required.contains(&id) {
            required.push(id);
        }
    }
    if required.len() > MAX_SETTINGS_ANCESTORS {
        return Err(invalid("牌组设置冲突分支过多，无法一次裁决。"));
    }
    let mut lists: Vec<&[String]> = vec![&required, &local.ancestors];
    for candidate in candidates {
        lists.push(&candidate.ancestors);
    }
    Ok(merge_ancestors(&lists))
}

pub(crate) fn address(id: &str, remote: &Snap) -> String {
    format!(
        "{WAIT_PREFIX}{}:{}",
        settings_hash(&json!(id)),
        settings_hash(&json!(remote.version()))
    )
}

/// 对齐 assertCompatibleWeights：只覆盖权重的牌组沿父链查生效模型。
pub(crate) fn assert_compatible_weights(decks: &[DeckRow], fsrs_version: &str) -> KnResult<()> {
    let mut map: HashMap<String, (Option<String>, Option<Value>)> = HashMap::new();
    for deck in decks {
        let overrides = match &deck.overrides {
            Some(text) if !text.is_empty() => {
                let parsed: Value = serde_json::from_str(text).map_err(|_| deck_error())?;
                normalize_review_overrides(&parsed)?
            }
            _ => Value::Null,
        };
        let normalized = if overrides.is_null() {
            None
        } else {
            Some(overrides)
        };
        map.insert(deck.id.clone(), (deck.parent_id.clone(), normalized));
    }
    for (id, (_, overrides)) in &map {
        let Some(weights) = overrides
            .as_ref()
            .and_then(|o| o.get("fsrsWeights"))
            .and_then(Value::as_array)
        else {
            continue;
        };
        if weights.is_empty() {
            continue;
        }
        let mut seen = HashSet::new();
        let mut cursor = Some(id.clone());
        let mut effective = fsrs_version.to_owned();
        while let Some(cur) = cursor {
            if !seen.insert(cur.clone()) {
                return Err(invalid("牌组目录包含循环。"));
            }
            let Some((parent, over)) = map.get(&cur) else {
                break;
            };
            if let Some(version) = over
                .as_ref()
                .and_then(|o| o.get("fsrsVersion"))
                .and_then(Value::as_str)
            {
                effective = version.to_owned();
                break;
            }
            cursor = parent.clone();
        }
        if !is_compatible_fsrs_pair(&effective, weights) {
            return Err(invalid("FSRS 参数无效。"));
        }
    }
    Ok(())
}
