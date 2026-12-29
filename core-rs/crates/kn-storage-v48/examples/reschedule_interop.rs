//! 桌面构建（`npm run build`）后运行：
//! `cargo run --offline --manifest-path core-rs/Cargo.toml -p kn-storage-v48 --example reschedule_interop`
//! 仅操作本进程在临时目录新建的隔离库，不接受外部资料库路径。
#![forbid(unsafe_code)]
use kn_storage_v48::{connection::LibraryConn, mobile};
use serde_json::{json, Value};
use std::{error::Error, fs, path::Path, process::Command};

type Result<T> = std::result::Result<T, Box<dyn Error>>;
const VERSION: &str = "ts-fsrs/6.0.0:FSRS-6";
const HOUR: u32 = 4;
const TZ: &str = "UTC";
const NOW: i64 = 1_700_086_400_000;
const LATE_AT: i64 = NOW + 2 * 3_600_000;

fn desktop(root: &Path, step: &str) -> Result<()> {
    let status = Command::new("node")
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.."))
        .args(["tests/mobile-reschedule-interop.cjs", step])
        .arg(root)
        .status()?;
    if !status.success() {
        return Err(format!("desktop {step}: {status}").into());
    }
    Ok(())
}

fn call(db: &mut rusqlite::Connection, op: &str, a: Value) -> Result<Value> {
    Ok(mobile::call(db, op, a)?)
}

fn profile(retention: f64) -> Value {
    json!({
        "fsrsVersion": "FSRS-6",
        "desiredRetention": retention,
        "maximumInterval": 36500,
        "fsrsWeights": [],
        "easyDays": [1, 1, 1, 1, 1, 1, 1]
    })
}

fn preview(
    db: &mut rusqlite::Connection,
    target_deck: &str,
    control_deck: &str,
    retention: f64,
) -> Result<Value> {
    let patch = json!({
        "settings": { "fsrsVersion": "FSRS-6", "dayStartHour": HOUR, "rescheduleOnChange": true },
        "decks": [{ "id": target_deck, "overrides": { "desiredRetention": retention } }]
    });
    let profiles = json!({
        target_deck: profile(retention),
        control_deck: profile(0.90)
    });
    call(
        db,
        "mobileReschedule",
        json!({
            "action": "preview",
            "now": NOW,
            "tz": TZ,
            "hour": HOUR,
            "loadBalance": false,
            "reviewFuzz": false,
            // 调用方只把有效预设发生变化的牌组（目标牌组）纳入重排范围。
            "scope": [target_deck],
            "profiles": profiles,
            "patch": patch
        }),
    )
}

fn confirm(db: &mut rusqlite::Connection, token: &Value, at: i64) -> Result<Value> {
    call(
        db,
        "mobileReschedule",
        json!({ "action": "confirm", "token": token, "now": at, "tz": TZ }),
    )
}

fn card(db: &rusqlite::Connection, id: &str) -> Result<Value> {
    db.query_row(
        "SELECT due_at,state,revision,algorithm_version FROM review_cards WHERE node_id=?1",
        [id],
        |r| {
            Ok(json!({
                "due_at": r.get::<_, i64>(0)?,
                "state": r.get::<_, String>(1)?,
                "revision": r.get::<_, i64>(2)?,
                "algorithm_version": r.get::<_, String>(3)?
            }))
        },
    )
    .map_err(|e| format!("{id}: {e}").into())
}

fn reschedule_ops(db: &rusqlite::Connection) -> Result<Vec<Value>> {
    let mut stmt = db.prepare(
        "SELECT o.event_id,o.node_id,o.reviewed_at,o.after_state \
         FROM hist.study_operations o JOIN sync_op_stream s ON s.event_id=o.event_id \
         WHERE o.session_id='sync-schedule-v1' AND o.kind='schedule' AND s.kind='study' \
         ORDER BY o.rowid",
    )?;
    let rows = stmt
        .query_map([], |r| {
            Ok(json!({
                "event_id": r.get::<_, String>(0)?,
                "node_id": r.get::<_, String>(1)?,
                "reviewed_at": r.get::<_, i64>(2)?,
                "after_state": r.get::<_, String>(3)?
            }))
        })?
        .collect::<rusqlite::Result<Vec<Value>>>()?;
    // 同一会话也承载桌面加入复习等队列操作，这里只取重排排程写入（details.operation=schedule）。
    let rows = rows
        .into_iter()
        .filter(|row| {
            let Ok(envelope) =
                serde_json::from_str::<Value>(row["after_state"].as_str().unwrap_or_default())
            else {
                return false;
            };
            let Ok(details) =
                serde_json::from_str::<Value>(envelope["details"].as_str().unwrap_or_default())
            else {
                return false;
            };
            details["operation"] == "schedule"
        })
        .collect();
    Ok(rows)
}

fn exercise(root: &Path) -> Result<()> {
    desktop(root, "seed")?;
    let seed: Value = serde_json::from_slice(&fs::read(root.join("seed.json"))?)?;
    let target = seed["target"].as_str().ok_or("missing target")?;
    let control = seed["control"].as_str().ok_or("missing control")?;
    let target_deck = seed["targetDeck"].as_str().ok_or("missing targetDeck")?;
    let control_deck = seed["controlDeck"].as_str().ok_or("missing controlDeck")?;
    let control_due = seed["controlDue"].as_i64().ok_or("missing controlDue")?;

    let mut lib = LibraryConn::open(&root.join("mobile"), false)?;
    // 1) 预览 + 取消不得写入任何表。
    let cancel_token = preview(&mut lib.conn, target_deck, control_deck, 0.80)?["token"].clone();
    assert_eq!(
        call(
            &mut lib.conn,
            "mobileReschedule",
            json!({ "action": "cancel", "token": cancel_token, "now": NOW, "tz": TZ })
        )?,
        json!({ "ok": true })
    );
    assert!(confirm(&mut lib.conn, &cancel_token, NOW).is_err());
    assert_eq!(reschedule_ops(&lib.conn)?, Vec::<Value>::new());

    // 2) 仅目标牌组有效预设变更（0.90 -> 0.80），确认落盘并校验 Rust 写入。
    let pre = preview(&mut lib.conn, target_deck, control_deck, 0.80)?;
    let token = pre["token"].clone();
    assert_eq!(pre["summary"]["total"]["participating"], 1);
    let confirmed = confirm(&mut lib.conn, &token, NOW)?;
    assert_eq!(confirmed["rescheduled"], 1);
    assert!(confirm(&mut lib.conn, &token, NOW).is_err());

    let expected = card(&lib.conn, target)?;
    assert_eq!(expected["algorithm_version"], VERSION);
    assert_eq!(card(&lib.conn, control)?["due_at"], control_due);

    let ops = reschedule_ops(&lib.conn)?;
    assert_eq!(ops.len(), 1, "重排应只写一条同步排程操作");
    let event_id = ops[0]["event_id"].as_str().ok_or("missing event_id")?;
    assert!(event_id.starts_with("schedule:"));
    assert_eq!(ops[0]["node_id"], target);
    assert_eq!(ops[0]["reviewed_at"], NOW);
    let envelope: Value = serde_json::from_str(
        ops[0]["after_state"]
            .as_str()
            .ok_or("missing after_state")?,
    )?;
    let after: Value =
        serde_json::from_str(envelope["schedule"].as_str().ok_or("missing schedule")?)?;
    assert_eq!(after["review"]["due_at"], expected["due_at"]);
    assert_eq!(after["review"]["state"], expected["state"]);
    assert_eq!(envelope["compensation"], true);
    let ids = vec![event_id.to_string()];
    drop(lib);

    fs::write(
        root.join("expected.json"),
        serde_json::to_vec_pretty(&json!({
            "expected": expected,
            "ids": ids,
            "lateAt": LATE_AT
        }))?,
    )?;
    desktop(root, "verify")
}

fn main() -> Result<()> {
    let root = std::env::temp_dir().join(format!("kn-reschedule-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&root)?;
    let result = exercise(&root);
    let _ = fs::remove_dir_all(&root);
    result
}
