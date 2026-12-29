//! 强制同步候选归组与确认绑定：纯语义，不读文件、不访问网络。
use kn_kernel::{
    AcceptedForceTarget, ForceAdoptConfirmation, ForceCandidateEntry, ForceCandidateSource,
    ForceConfirmationResult, ForceConflict, ForceInspectionResult, KnResult,
};
use std::collections::BTreeMap;

fn is_hash(v: &str) -> bool {
    v.len() == 64 && v.bytes().all(|b| matches!(b, b'a'..=b'f' | b'0'..=b'9'))
}

use kn_kernel::{ForceLineage, ForceRelation};

// parents 是有界的祖先集合，顺序不代表距离。只返回证据，不授权覆盖或推进游标。
fn compare_lineage(e: &ForceCandidateEntry) -> (ForceRelation, Vec<String>) {
    use ForceRelation::{LocalAhead, RemoteAhead, Same, SharedAncestors, Unknown};
    let (
        Some(ForceLineage {
            generation,
            parents,
        }),
        Some(remote),
    ) = (&e.local_lineage, &e.parents)
    else {
        return (Unknown, vec![]);
    };
    let valid = |id: &str, list: &[Option<String>]| {
        is_hash(id) && list.len() <= 256 && list.iter().flatten().all(|p| is_hash(p) && p != id)
    };
    if !e.online || !valid(generation, parents) || !valid(&e.generation, remote) {
        return (Unknown, vec![]);
    }
    if generation == &e.generation {
        return (Same, vec![generation.clone()]);
    }
    let local_has = parents.iter().flatten().any(|p| p == &e.generation);
    let remote_has = remote.iter().flatten().any(|p| p == generation);
    match (local_has, remote_has) {
        (true, true) => (Unknown, vec![]),
        (true, false) => (LocalAhead, vec![e.generation.clone()]),
        (false, true) => (RemoteAhead, vec![generation.clone()]),
        (false, false) => {
            let mut common: Vec<_> = parents
                .iter()
                .flatten()
                .filter(|p| remote.iter().flatten().any(|r| r == *p))
                .cloned()
                .collect();
            common.sort_unstable();
            common.dedup();
            (
                if common.is_empty() {
                    Unknown
                } else {
                    SharedAncestors
                },
                common,
            )
        }
    }
}

pub fn group_force_conflicts(entries: &[ForceCandidateEntry]) -> KnResult<ForceInspectionResult> {
    let mut groups: BTreeMap<String, ForceConflict> = BTreeMap::new();
    for e in entries {
        if !is_hash(&e.generation) {
            continue;
        }
        let (relation, common_generations) = compare_lineage(e);
        let source = ForceCandidateSource {
            relation,
            common_generations,
            peer_device_id: e.peer_device_id.clone(),
            device_name: e.device_name.clone(),
            peer_name: e.peer_name.clone(),
            online: e.online,
            digest: e.digest.clone().filter(|d| is_hash(d)),
            at: e.at.filter(|a| *a > 0),
        };
        let group = groups
            .entry(e.generation.clone())
            .or_insert_with(|| ForceConflict {
                generation: e.generation.clone(),
                peer_name: e.peer_name.clone(),
                peer_device_id: Some(e.peer_device_id.clone()),
                online: false,
                digest: None,
                at: None,
                sources: Vec::new(),
            });
        group.sources.push(source.clone());
        if source.online {
            group.online = true;
            group.peer_device_id = Some(source.peer_device_id);
            group.peer_name = source.peer_name;
            group.digest = source.digest;
            group.at = source.at;
        } else if !group.online && group.at.is_none() {
            group.at = source.at;
        }
    }
    let conflicts: Vec<ForceConflict> = groups.into_values().collect();
    let conflict = conflicts
        .iter()
        .find(|c| c.online)
        .cloned()
        .or_else(|| conflicts.first().cloned());
    Ok(ForceInspectionResult {
        conflicts,
        conflict,
    })
}

pub fn check_force_confirmation(
    confirmation: &ForceAdoptConfirmation,
    accepted: &[AcceptedForceTarget],
) -> ForceConfirmationResult {
    let stale = || ForceConfirmationResult {
        valid: false,
        reason: "stale".to_string(),
        generation: None,
        digest: None,
        peer_device_id: None,
    };
    if !is_hash(&confirmation.generation)
        || !is_hash(&confirmation.digest)
        || confirmation
            .local_revision
            .as_deref()
            .is_none_or(str::is_empty)
        || confirmation.targets.is_none()
    {
        return stale();
    }
    let mut current: Vec<String> = accepted
        .iter()
        .map(|t| format!("{}:{}", t.device_id, t.invite_id))
        .collect();
    current.sort();
    let mut seen: Vec<String> = confirmation
        .targets
        .as_ref()
        .map(|rows| {
            rows.iter()
                .map(|t| format!("{}:{}", t.id, t.grant))
                .collect()
        })
        .unwrap_or_default();
    seen.sort();
    if seen.is_empty() || seen != current {
        return ForceConfirmationResult {
            valid: false,
            reason: "targetsChanged".to_string(),
            generation: None,
            digest: None,
            peer_device_id: None,
        };
    }
    ForceConfirmationResult {
        valid: true,
        reason: "valid".to_string(),
        generation: Some(confirmation.generation.clone()),
        digest: Some(confirmation.digest.clone()),
        peer_device_id: Some(confirmation.peer_device_id.clone()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use kn_kernel::ForceConfirmationTarget;

    fn hash(ch: char) -> String {
        ch.to_string().repeat(64)
    }
    fn entry(peer: &str, gen_ch: char, online: bool, at: Option<i64>) -> ForceCandidateEntry {
        ForceCandidateEntry {
            local_lineage: None,
            parents: None,
            generation: hash(gen_ch),
            peer_device_id: peer.into(),
            device_name: peer.into(),
            peer_name: peer.into(),
            online,
            digest: Some(hash('d')),
            at,
        }
    }

    #[test]
    fn force_lineage_is_per_source_and_never_guesses_from_order() -> KnResult<()> {
        use ForceRelation::{LocalAhead, RemoteAhead, SharedAncestors, Unknown};
        let mut e = entry("phone", 'b', true, None);
        e.local_lineage = Some(ForceLineage {
            generation: hash('a'),
            parents: vec![None, Some(hash('d')), Some(hash('c'))],
        });
        assert_eq!(compare_lineage(&e), (Unknown, vec![]));
        e.parents = Some(vec![None, Some(hash('d')), Some(hash('c'))]);
        assert_eq!(
            compare_lineage(&e),
            (SharedAncestors, vec![hash('c'), hash('d')])
        );
        let mut other = e.clone();
        other.peer_device_id = "tablet".into();
        other.parents = Some(vec![Some(hash('a'))]);
        let grouped = group_force_conflicts(&[e.clone(), other.clone()])?;
        assert_eq!(grouped.conflicts[0].sources[0].relation, SharedAncestors);
        assert_eq!(grouped.conflicts[0].sources[1].relation, RemoteAhead);
        e.generation = hash('c');
        e.parents = Some(vec![None]);
        assert_eq!(compare_lineage(&e), (LocalAhead, vec![hash('c')]));
        for parents in [
            vec![Some(hash('a'))],
            vec![Some(hash('c'))],
            vec![None; 257],
            vec![Some("bad".into())],
        ] {
            e.parents = Some(parents);
            assert_eq!(compare_lineage(&e), (Unknown, vec![]));
        }
        other.online = false;
        assert_eq!(compare_lineage(&other), (Unknown, vec![]));
        Ok(())
    }

    #[test]
    fn force_inspection_groups_same_generation_and_keeps_all_devices() -> KnResult<()> {
        let out = group_force_conflicts(&[
            entry("B", 'a', true, Some(10)),
            entry("C", 'b', true, None),
            entry("D", 'a', false, Some(5)),
            entry("X", 'z', true, Some(1)),
        ])?;
        assert_eq!(out.conflicts.len(), 2);
        assert_eq!(
            out.conflict.as_ref().map(|c| c.generation.clone()),
            Some(hash('a'))
        );
        let first = &out.conflicts[0];
        assert_eq!(first.sources.len(), 2);
        assert!(first.online);
        assert_eq!(first.at, Some(10));
        Ok(())
    }

    #[test]
    fn force_inspection_confirmation_binds_revision_and_targets() {
        let accepted = vec![
            AcceptedForceTarget {
                device_id: "B".into(),
                invite_id: "g1".into(),
            },
            AcceptedForceTarget {
                device_id: "C".into(),
                invite_id: "g2".into(),
            },
        ];
        let mut conf = ForceAdoptConfirmation {
            peer_device_id: "B".into(),
            generation: hash('a'),
            digest: hash('d'),
            local_revision: Some("rev1".into()),
            targets: Some(vec![
                ForceConfirmationTarget {
                    id: "C".into(),
                    grant: "g2".into(),
                },
                ForceConfirmationTarget {
                    id: "B".into(),
                    grant: "g1".into(),
                },
            ]),
        };
        let ok = check_force_confirmation(&conf, &accepted);
        assert!(ok.valid && ok.reason == "valid");
        assert!(conf.targets.as_mut().and_then(Vec::pop).is_some());
        let changed = check_force_confirmation(&conf, &accepted);
        assert!(!changed.valid && changed.reason == "targetsChanged");
        conf.targets = Some(vec![ForceConfirmationTarget {
            id: "B".into(),
            grant: "g1".into(),
        }]);
        conf.local_revision = Some(String::new());
        let stale = check_force_confirmation(&conf, &accepted);
        assert!(!stale.valid && stale.reason == "stale");
    }
}
