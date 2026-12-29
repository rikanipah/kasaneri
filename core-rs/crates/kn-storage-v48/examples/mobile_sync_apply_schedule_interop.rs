//! 桌面 `applySyncOps` 与 Rust `mobileSyncApplyOps` 排程/优先度跨端互操作回归：
//! `cargo run --offline --manifest-path core-rs/Cargo.toml -p kn-storage-v48 --example mobile_sync_apply_schedule_interop`
//! 仅操作本进程在临时目录新建的隔离库，不接受外部资料库路径。
#![forbid(unsafe_code)]
use kn_storage_v48::{connection::LibraryConn, invariants::assert_all_db_invariants, mobile};
use serde_json::{json, Value};
use std::{error::Error, fs, path::Path, process::Command};

type Result<T> = std::result::Result<T, Box<dyn Error>>;

fn desktop(root: &Path, step: &str) -> Result<()> {
    let status = Command::new("node")
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.."))
        .args(["tests/mobile-sync-apply-schedule-interop.cjs", step])
        .arg(root)
        .status()?;
    if !status.success() {
        return Err(format!("desktop {step}: {status}").into());
    }
    Ok(())
}

fn json_rows(db: &rusqlite::Connection, sql: &str) -> Result<Value> {
    let raw: String = db.query_row(sql, [], |row| row.get(0))?;
    Ok(serde_json::from_str(&raw)?)
}

fn settings_snapshot(db: &rusqlite::Connection) -> Result<Value> {
    let mut stmt = db.prepare("SELECT key,value FROM settings ORDER BY key")?;
    let rows = stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut items = Vec::new();
    for row in rows {
        let (key, raw) = row?;
        let value = serde_json::from_str::<Value>(&raw).unwrap_or(Value::String(raw));
        items.push(json!({"key": key, "value": value}));
    }
    Ok(Value::Array(items))
}

fn snapshot(db: &rusqlite::Connection) -> Result<Value> {
    let review_cards = json_rows(
        db,
        "SELECT coalesce(json_group_array(json_object('node_id',node_id,'enabled',enabled,'due_at',due_at,
           'stage',stage,'state',state,'day_learning',day_learning,'learning_step',learning_step,
           'algorithm_version',algorithm_version,'revision',revision,'buried_until',buried_until,
           'last_review_at',last_review_at)),'[]')
         FROM (SELECT node_id,enabled,due_at,stage,state,day_learning,learning_step,algorithm_version,
                 revision,buried_until,last_review_at FROM review_cards ORDER BY node_id)",
    )?;
    let reading_state = json_rows(
        db,
        "SELECT coalesce(json_group_array(json_object('node_id',node_id,'due_at',due_at,
           'interval_ms',interval_ms,'reps',reps,'last_read_at',last_read_at,'enabled',enabled,
           'revision',revision,'reading_position',reading_position,'postponed_at',postponed_at,
           'buried_until',buried_until,'folder_id',folder_id,'eligible',eligible)),'[]')
         FROM (SELECT node_id,due_at,interval_ms,reps,last_read_at,enabled,revision,reading_position,
                 postponed_at,buried_until,folder_id,eligible FROM reading_state ORDER BY node_id)",
    )?;
    let node_tags = json_rows(
        db,
        "SELECT coalesce(json_group_array(json_object('node_id',node_id,'tag',tag)),'[]')
         FROM (SELECT node_id,tag FROM node_tags ORDER BY node_id,tag)",
    )?;
    let study_operations = json_rows(
        db,
        "SELECT coalesce(json_group_array(json_object('event_id',event_id,'session_id',session_id,
           'node_id',node_id,'kind',kind,'reviewed_at',reviewed_at,'before_state',before_state,
           'after_state',after_state,'undone_at',undone_at)),'[]')
         FROM (SELECT event_id,session_id,node_id,kind,reviewed_at,before_state,after_state,undone_at
               FROM hist.study_operations ORDER BY rowid)",
    )?;
    let review_logs = json_rows(
        db,
        "SELECT coalesce(json_group_array(json_object('event_id',event_id,'node_id',node_id,
           'reviewed_at',reviewed_at,'rating',rating,'algorithm_version',algorithm_version,
           'before_state',before_state,'after_state',after_state,'details',details,'undone_at',undone_at,
           'before_stage',before_stage,'last_interval',last_interval,'duration_ms',duration_ms)),'[]')
         FROM (SELECT event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,
                 details,undone_at,before_stage,last_interval,duration_ms FROM hist.review_log ORDER BY rowid)",
    )?;
    let reading_logs = json_rows(
        db,
        "SELECT coalesce(json_group_array(json_object('event_id',event_id,'node_id',node_id,
           'reviewed_at',reviewed_at,'action',action,'before_state',before_state,'after_state',after_state,
           'undone_at',undone_at)),'[]')
         FROM (SELECT event_id,node_id,reviewed_at,action,before_state,after_state,undone_at
               FROM hist.reading_log ORDER BY rowid)",
    )?;
    let stream = json_rows(
        db,
        "SELECT coalesce(json_group_array(json_object('seq',seq,'kind',kind,'event_id',event_id)),'[]')
         FROM (SELECT seq,kind,event_id FROM sync_op_stream ORDER BY seq)",
    )?;
    let settings = settings_snapshot(db)?;
    Ok(json!({
        "reviewCards": review_cards,
        "readingState": reading_state,
        "nodeTags": node_tags,
        "studyOperations": study_operations,
        "reviewLogs": review_logs,
        "readingLogs": reading_logs,
        "stream": stream,
        "settings": settings,
    }))
}

fn run_case(root: &Path, name: &str, batch: &[Value]) -> Result<Value> {
    let mut lib = LibraryConn::open(&root.join(format!("{name}-rust")), false)?;
    let result = mobile::call(
        &mut lib.conn,
        "mobileSyncApplyOps",
        json!({"ops": batch, "clockToleranceMs": 120000}),
    )?;
    let snap = snapshot(&lib.conn)?;
    let mut case = json!({"result": result, "snapshot": snap});
    if name == "normal" {
        let again = mobile::call(
            &mut lib.conn,
            "mobileSyncApplyOps",
            json!({"ops": batch, "clockToleranceMs": 120000}),
        )?;
        let snap_again = snapshot(&lib.conn)?;
        case["duplicate"] = json!({"result": again, "snapshot": snap_again});
    }
    let report = assert_all_db_invariants(&lib.conn)?;
    if !report.ok {
        return Err(format!("invariants violated: {:?}", report.violations).into());
    }
    drop(lib);
    Ok(case)
}

fn exercise(root: &Path) -> Result<()> {
    desktop(root, "seed")?;
    let ops: Vec<Value> = serde_json::from_str(&fs::read_to_string(root.join("ops.json"))?)?;
    let seed: Value = serde_json::from_slice(&fs::read(root.join("seed.json"))?)?;
    let index = seed["divergedIndex"].as_u64().unwrap_or(0) as usize;
    let diverged_op = ops
        .get(index)
        .cloned()
        .ok_or("missing diverged schedule op")?;
    let mut out = serde_json::Map::new();
    out.insert("normal".to_owned(), run_case(root, "normal", &ops)?);
    out.insert(
        "diverged".to_owned(),
        run_case(root, "diverged", std::slice::from_ref(&diverged_op))?,
    );
    fs::write(
        root.join("rust.json"),
        serde_json::to_vec_pretty(&Value::Object(out))?,
    )?;
    desktop(root, "verify")
}

fn main() -> Result<()> {
    let root =
        std::env::temp_dir().join(format!("kn-sync-apply-schedule-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&root)?;
    let result = exercise(&root);
    let _ = fs::remove_dir_all(&root);
    result
}
