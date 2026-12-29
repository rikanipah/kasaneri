//! L2 跨端共享同步协议、三路冲突合并、网络竞速与 `.kn` 备份/导入引擎（禁用 unsafe、零裸 SQL）。
#![forbid(unsafe_code)]

pub mod auth;
pub mod conflict_counts;
pub mod conflicts;
pub mod content_version;
pub mod event_index;
pub mod force_inspection;
pub mod gap_index;
pub mod history_exchange;
pub mod network;
pub mod package;
pub mod stream_page;
pub mod tree_conflict;
pub mod tree_conflict_json;

#[cfg(test)]
mod tests {
    use std::fs;
    use std::net::TcpListener;

    use kn_kernel::{
        CardCreateRequest, ContentVersionSnapshot, PeerHandshakeInput, ThreeWayMergeRequest,
        VerifySyncRequestInput, PRIORITY_SCALE_ASCENDING,
    };
    use kn_storage_v48::card_ops::{browse_cards, card_create};
    use kn_storage_v48::connection::LibraryConn;
    use kn_storage_v48::fts::flush_fts_dirty;
    use uuid::Uuid;

    use crate::auth::{
        check_peer_handshake, device_proof, signed_sync_headers, sync_token_v1,
        verify_sync_request, NonceReplayCache,
    };
    use crate::conflicts::three_way_merge_content;
    use crate::event_index::{
        compute_event_diff, diff_bucket_keys, event_ids_digest, event_index_buckets,
    };
    use crate::network::{next_auto_sync_delay_ms, race_tcp_addresses};
    use crate::package::{
        import_kn_to_v48_dir, inspect_kn_package, pack_kn_backup, plan_snapshot_retention,
    };

    #[test]
    fn auth_signing_verification_replay_and_clock_skew() {
        let cache = NonceReplayCache::default();
        let now = 1_760_000_000_000i64;
        let headers =
            signed_sync_headers("secret-pass", "POST", "/sync/ops", r#"{"a":1}"#, now, None)
                .ok()
                .unwrap_or_else(|| unreachable!());
        let verify_req = VerifySyncRequestInput {
            protocol: Some(headers.protocol.clone()),
            time: Some(headers.time.clone()),
            nonce: Some(headers.nonce.clone()),
            token: Some(headers.token.clone()),
            passphrase: "secret-pass".to_string(),
            method: "POST".to_string(),
            path: "/sync/ops".to_string(),
            body: r#"{"a":1}"#.to_string(),
            now_ms: now + 1000,
        };
        assert_eq!(verify_sync_request(&verify_req, Some(&cache)).ok(), Some(0));
        // 重放拦截
        assert_eq!(
            verify_sync_request(&verify_req, Some(&cache)).ok(),
            Some(409)
        );
        // 时钟偏差超过 2 分钟拦截
        let mut skewed = verify_req.clone();
        skewed.now_ms = now + 180_000;
        assert_eq!(verify_sync_request(&skewed, Some(&cache)).ok(), Some(408));
        // 错口令拦截
        let mut wrong = verify_req;
        wrong.passphrase = "wrong".to_string();
        assert_eq!(verify_sync_request(&wrong, Some(&cache)).ok(), Some(401));

        let proof = device_proof("p", "c", "dev-1").ok().unwrap_or_default();
        assert_eq!(proof.len(), 64);
        let v1 = sync_token_v1("p", "GET", "/sync/ping", "")
            .ok()
            .unwrap_or_default();
        assert_eq!(v1.len(), 64);

        let peer = PeerHandshakeInput {
            app: Some("leafloop".to_string()),
            version: Some("0.10.0".to_string()),
            device_id: Some("peer-b".to_string()),
            priority_scale: Some(PRIORITY_SCALE_ASCENDING.to_string()),
            content_versions: Some(1),
            study_changes: Some(1),
            event_receipts: Some(1),
            discard_receipts: Some(1),
            now_ms: Some(now),
        };
        assert!(check_peer_handshake(&peer, "0.10.0", "peer-a", now + 500).is_ok());
    }

    #[test]
    fn event_index_digest_buckets_and_three_way_merge() {
        let a = vec!["e2".to_string(), "e1".to_string(), "e2".to_string()];
        let b = vec!["e1".to_string(), "e3".to_string()];
        let diff = compute_event_diff(&a, &b).ok();
        assert!(diff.is_some());
        if let Some(d) = diff {
            assert!(!d.identical);
            assert_eq!(d.missing_locally, vec!["e3".to_string()]);
            assert_eq!(d.missing_remotely, vec!["e2".to_string()]);
        }
        let ba = event_index_buckets(&a).ok().unwrap_or_default();
        let bb = event_index_buckets(&b).ok().unwrap_or_default();
        assert!(!diff_bucket_keys(&ba, &bb).is_empty());
        assert_eq!(
            event_ids_digest(&["b".to_string(), "a".to_string()]).ok(),
            event_ids_digest(&["a".to_string(), "b".to_string(), "a".to_string()]).ok()
        );

        let base = ContentVersionSnapshot {
            version_id: "v0".to_string(),
            parents: vec![],
            title: "原标题".to_string(),
            content: "原正文".to_string(),
            answer: "原答案".to_string(),
            tags: vec!["math".to_string()],
            deleted: false,
        };
        let local = ContentVersionSnapshot {
            version_id: "v1".to_string(),
            parents: vec!["v0".to_string()],
            title: "新标题".to_string(),
            content: "原正文".to_string(),
            answer: "原答案".to_string(),
            tags: vec!["math".to_string(), "rust".to_string()],
            deleted: false,
        };
        let remote = ContentVersionSnapshot {
            version_id: "v2".to_string(),
            parents: vec!["v0".to_string()],
            title: "原标题".to_string(),
            content: "远端正文".to_string(),
            answer: "原答案".to_string(),
            tags: vec!["math".to_string(), "sync".to_string()],
            deleted: false,
        };
        let merged = three_way_merge_content(&ThreeWayMergeRequest {
            base: Some(base),
            local,
            remote,
            history: vec![],
        });
        assert_eq!(merged.status, "conflict");
        assert_eq!(merged.conflict_fields, ["title", "content", "tags"]);
        assert_eq!(merged.lca_version_id.as_deref(), Some("v0"));
        assert!(merged.merged.is_none());
    }

    #[test]
    fn kn_backup_inspect_and_atomic_import_roundtrip() {
        let root = std::env::temp_dir().join(format!("kn-sync-pkg-{}", Uuid::new_v4()));
        let src = root.join("src-lib");
        let dst = root.join("restored-lib");
        let kn_file = root.join("export").join("test-lib.kn");

        {
            let lib = LibraryConn::open(&src, true).ok();
            assert!(lib.is_some());
            if let Some(l) = lib {
                let _ = card_create(
                    &l.conn,
                    &CardCreateRequest {
                        id: None,
                        kind: "cloze".to_string(),
                        parent_id: "folder:unfiled".to_string(),
                        folder_id: None,
                        source_id: None,
                        title: "备份往返验证卡".to_string(),
                        content: Some("热力学第二定律与熵增原理".to_string()),
                        answer: Some("孤立系统熵不减".to_string()),
                        position: Some(0),
                        priority: Some(6),
                        review_deck_id: None,
                        system_folder_id: None,
                        now_ms: None,
                    },
                );
            }
        }
        let _ = fs::create_dir_all(src.join("assets"));
        let _ = fs::write(src.join("assets").join("demo.bin"), b"kasaneri-asset-bytes");

        let backup = pack_kn_backup(&src, &kn_file, "测试库").ok();
        assert!(backup.is_some());
        let inspect = inspect_kn_package(&kn_file).ok();
        assert!(inspect
            .as_ref()
            .is_some_and(|i| i.valid && i.asset_count == 1));

        let imported = import_kn_to_v48_dir(&kn_file, &dst).ok();
        assert!(imported
            .as_ref()
            .is_some_and(|r| r.invariants_ok && r.schema_version == 48 && r.assets_installed == 1));

        let reopened = LibraryConn::open(&dst, false).ok();
        assert!(reopened.is_some());
        if let Some(l) = reopened {
            let _ = flush_fts_dirty(&l.conn, None);
            let page = browse_cards(
                &l.conn,
                &kn_kernel::BrowseRequest {
                    query: "热力学".to_string(),
                    scope: Some("all".to_string()),
                    container_id: None,
                    after_updated_at: None,
                    after_id: None,
                    limit: Some(10),
                },
            )
            .ok();
            assert_eq!(page.map(|p| p.items.len()), Some(1));
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn happy_eyeballs_and_retention_plan_work() {
        let listener = TcpListener::bind("127.0.0.1:0").ok();
        assert!(listener.is_some());
        if let Some(l) = listener {
            let addr = l
                .local_addr()
                .ok()
                .map(|a| a.to_string())
                .unwrap_or_default();
            let res = race_tcp_addresses(
                &["127.0.0.1:1".to_string(), addr.clone()],
                Some(20),
                Some(500),
                Some(2000),
            );
            assert_eq!(res.winner.as_deref(), Some(addr.as_str()));
        }
        assert_eq!(next_auto_sync_delay_ms(0, true), 2_500);
        assert_eq!(next_auto_sync_delay_ms(10, false), 320_000);

        let names = vec![
            "Kasaneri-快照-2026-12-01T00-00-00-000Z".to_string(),
            "Kasaneri-快照-2026-12-10T00-00-00-000Z".to_string(),
            "Kasaneri-快照-2026-12-25T00-00-00-000Z".to_string(),
        ];
        let plan = plan_snapshot_retention(&names, "Kasaneri-快照-2026-12-25T00-00-00-000Z", 10, 2);
        assert_eq!(plan.expired.len(), 2);
        assert_eq!(plan.excess.len(), 1);
    }
}
