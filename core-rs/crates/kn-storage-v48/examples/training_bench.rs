//! FSRS-6 大库训练耗时基准（仅限 FSRS-6；仅在 os.tmpdir() 新建隔离临时库，严禁触碰正式资料库）。
//! 运行：cargo run -p kn-storage-v48 --example training_bench -- 500
//! 参数：[rows]（默认 50000）[--cards N] [--page-size N] [--deck ID] [--rowid]
//!       [--epochs N] [--skip-optimize]
#![forbid(unsafe_code)]

use kn_fsrs6::{compute_fsrs6_parameters, convert_csv_to_fsrs6_items_with_card_ids};
use kn_kernel::{Fsrs6CsvConvertInput, Fsrs6OptimizeConfig, TimezoneSpec};
use kn_storage_v48::{connection::LibraryConn, mobile};
use rusqlite::params;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::error::Error;
use std::fs;
use std::time::Instant;

const DAY_MS: i64 = 86_400_000;
const BASE_MS: i64 = 1_700_000_000_000;
const DECK_ID: &str = "bench-root";
const CSV_HEADER: &str = "card_id,review_time,review_rating,review_state,review_duration";
const STATE_NAMES: [&str; 4] = ["New", "Learning", "Review", "Relearning"];

type Result<T> = std::result::Result<T, Box<dyn Error>>;

#[derive(Default)]
struct Options {
    rows: usize,
    cards: usize,
    page_size: u32,
    deck: Option<String>,
    latest: bool,
    epochs: Option<usize>,
    skip_optimize: bool,
}

fn next_value(args: &mut impl Iterator<Item = String>, flag: &str) -> Result<String> {
    args.next()
        .ok_or_else(|| format!("{flag} 缺少参数值").into())
}

fn parse_args() -> Result<Options> {
    let mut opts = Options {
        rows: 50_000,
        page_size: 500,
        latest: true,
        ..Options::default()
    };
    let mut rows_set = false;
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--cards" => opts.cards = next_value(&mut args, "--cards")?.parse()?,
            "--page-size" => opts.page_size = next_value(&mut args, "--page-size")?.parse()?,
            "--deck" => opts.deck = Some(next_value(&mut args, "--deck")?),
            "--epochs" => opts.epochs = Some(next_value(&mut args, "--epochs")?.parse()?),
            "--rowid" => opts.latest = false,
            "--skip-optimize" => opts.skip_optimize = true,
            _ if arg.starts_with('-') => return Err(format!("未知参数：{arg}").into()),
            _ if !rows_set => {
                opts.rows = arg.parse()?;
                rows_set = true;
            }
            _ => return Err(format!("多余的位置参数：{arg}").into()),
        }
    }
    if opts.rows == 0 {
        return Err("rows 必须大于 0".into());
    }
    if opts.cards == 0 {
        opts.cards = (opts.rows / 50).clamp(1, 1000);
    }
    opts.cards = opts.cards.clamp(1, opts.rows);
    opts.page_size = opts.page_size.clamp(1, 5000);
    Ok(opts)
}

fn ms_since(started: Instant) -> f64 {
    started.elapsed().as_secs_f64() * 1000.0
}

fn round3(value: f64) -> f64 {
    (value * 1000.0).round() / 1000.0
}

const LOG_SQL: &str = r#"INSERT INTO hist.review_log(event_id,node_id,reviewed_at,rating,
algorithm_version,before_state,after_state,details)
WITH RECURSIVE seq(r) AS (SELECT 0 UNION ALL SELECT r+1 FROM seq WHERE r+1<?1)
SELECT 'ev-'||r,'bench-card-'||(r%?2),?3+(r/?2)*?4+(r%?2)*?5,
  CASE r%10 WHEN 0 THEN 1 WHEN 1 THEN 2 WHEN 2 THEN 2 WHEN 3 THEN 3
    WHEN 4 THEN 3 WHEN 5 THEN 3 WHEN 6 THEN 3 WHEN 7 THEN 3 ELSE 4 END,
  'FSRS-6',CASE WHEN r/?2=0 THEN '{"state":0}' ELSE '{"state":2}' END,'null','{"durationMs":3000}'
FROM seq"#;

/// 在隔离临时库内按卡/按日铺开合成复习日志：首评 state=0，其后 state=2，单卡每日一条。
fn seed(lib: &mut LibraryConn, opts: &Options) -> Result<f64> {
    let started = Instant::now();
    let deck_sql = format!(
        "INSERT INTO review_decks(id,parent_id,title,position,created_at,updated_at)
         VALUES ('{DECK_ID}',NULL,'{DECK_ID}',1,1,1)"
    );
    lib.conn.execute_batch(&deck_sql)?;
    for c in 0..opts.cards {
        let id = format!("bench-card-{c}");
        mobile::call(
            &mut lib.conn,
            "mobileCardSave",
            json!({"id":id,"kind":"cloze","title":format!("bench {c}"),
                "folderId":"folder:unfiled","parentId":"folder:unfiled","tags":[],"updatedAt":BASE_MS}),
        )?;
        lib.conn.execute(
            "UPDATE review_cards SET review_deck_id=?1 WHERE node_id=?2",
            params![DECK_ID, id],
        )?;
    }
    let slot_ms = DAY_MS / (opts.cards as i64 + 1);
    let rows = i64::try_from(opts.rows).map_err(|_| "rows 超出范围")?;
    let cards = i64::try_from(opts.cards).map_err(|_| "cards 超出范围")?;
    let tx = lib.conn.transaction()?;
    tx.execute(LOG_SQL, params![rows, cards, BASE_MS, DAY_MS, slot_ms])?;
    tx.commit()?;
    Ok(ms_since(started))
}

struct Pull {
    rows: Vec<Value>,
    pages: usize,
    wall_ms: f64,
    call_ms: f64,
}

fn pull(lib: &mut LibraryConn, opts: &Options) -> Result<Pull> {
    let started = Instant::now();
    let mut rows = Vec::with_capacity(opts.rows);
    let mut pages = 0usize;
    let mut call_ms = 0.0;
    let mut cursor = Value::Null;
    let mut after_rowid: i64 = 0;
    loop {
        let args = json!({"deckId":opts.deck,"sinceMs":0,"latest":opts.latest,
            "cursor":cursor,"afterRowid":after_rowid,"limit":opts.page_size});
        let call_started = Instant::now();
        let page = mobile::call(&mut lib.conn, "mobileTrainingCursor", args)?;
        call_ms += ms_since(call_started);
        pages += 1;
        let page_rows = page["rows"].as_array().ok_or("游标响应缺少 rows 数组")?;
        rows.extend(page_rows.iter().cloned());
        if pages > opts.rows.max(1) + 16 {
            return Err("游标分页未收敛".into());
        }
        if page["hasMore"].as_bool() != Some(true) {
            break;
        }
        if opts.latest {
            cursor = page.get("nextCursor").cloned().unwrap_or(Value::Null);
            if cursor.is_null() {
                break;
            }
        } else {
            after_rowid = page["nextRowid"].as_i64().ok_or("游标响应缺少 nextRowid")?;
        }
    }
    let wall_ms = ms_since(started);
    Ok(Pull {
        rows,
        pages,
        wall_ms,
        call_ms,
    })
}

fn json_or_null(text: Option<&str>) -> Value {
    text.and_then(|s| serde_json::from_str::<Value>(s).ok())
        .unwrap_or(Value::Null)
}

fn parse_state(row: &Value, details: &Value) -> i64 {
    let anki = match details["anki"]["type"].as_i64() {
        Some(0) => 1,
        Some(1 | 3) => 2,
        Some(2) => 3,
        _ => 0,
    };
    if anki > 0 {
        return anki;
    }
    let before = json_or_null(row["before_state"].as_str());
    let state = &before["state"];
    let named = STATE_NAMES.iter().position(|n| state.as_str() == Some(*n));
    match state {
        Value::Number(n) => n.as_i64().filter(|v| (0..=3).contains(v)).unwrap_or(2),
        Value::String(_) => named.map_or(2, |at| at as i64),
        _ => 2,
    }
}

fn parse_duration(details: &Value) -> i64 {
    let raw = details["anki"]["time"].as_i64().filter(|v| *v > 0);
    raw.or_else(|| details["durationMs"].as_i64())
        .filter(|v| (1..=2_147_483_647).contains(v))
        .unwrap_or(0)
}

/// 对齐桌面端 optimizer-input.ts：按事件次序临时编号、按最后出现位置倒序重排 CSV 卡号。
fn build_csv(rows: &[Value]) -> Result<(String, usize)> {
    let mut lines: Vec<String> = Vec::with_capacity(rows.len() + 1);
    lines.push(CSV_HEADER.to_string());
    let mut cards: HashMap<String, (usize, usize)> = HashMap::new();
    for row in rows {
        let node_id = row["node_id"].as_str().ok_or("训练行缺少 node_id")?;
        let reviewed_at = &row["reviewed_at"];
        let time = reviewed_at.as_i64().ok_or("训练行缺少 reviewed_at")?;
        let rating = row["rating"].as_i64().ok_or("训练行缺少 rating")?;
        let details = json_or_null(row["details"].as_str());
        let state = parse_state(row, &details);
        let duration = parse_duration(&details);
        let row_at = lines.len();
        let next = cards.len() + 1;
        let entry = cards.entry(node_id.to_owned()).or_insert((next, row_at));
        entry.1 = row_at;
        lines.push(format!("{},{time},{rating},{state},{duration}", entry.0));
    }
    let mut ordered: Vec<(usize, usize)> = cards.values().copied().collect();
    ordered.sort_by_key(|b| std::cmp::Reverse(b.1));
    let mut csv_ids = vec![String::new(); cards.len() + 1];
    for (index, (id, _)) in ordered.iter().enumerate() {
        if let Some(slot) = csv_ids.get_mut(*id) {
            *slot = format!("{:016}", index + 1);
        }
    }
    for line in lines.iter_mut().skip(1) {
        let Some(comma) = line.find(',') else {
            continue;
        };
        let id: usize = line[..comma].parse()?;
        let padded = csv_ids.get(id).ok_or("CSV 卡号越界")?;
        *line = format!("{padded}{}", &line[comma..]);
    }
    Ok((lines.join("\n"), cards.len()))
}

fn run(opts: &Options, dir: &std::path::Path) -> Result<Value> {
    let started = Instant::now();
    let mut lib = LibraryConn::open(dir, true)?;
    let seed_ms = seed(&mut lib, opts)?;
    let pulled = pull(&mut lib, opts)?;
    let csv_started = Instant::now();
    let (csv, card_count) = build_csv(&pulled.rows)?;
    let csv_ms = ms_since(csv_started);
    let csv_bytes = csv.len();
    let convert_started = Instant::now();
    let converted = convert_csv_to_fsrs6_items_with_card_ids(&Fsrs6CsvConvertInput {
        csv,
        next_day_starts_at: 4,
        timezone_or_offset: TimezoneSpec::Name("Asia/Shanghai".to_string()),
    })?;
    let convert_ms = ms_since(convert_started);
    let mut config = Fsrs6OptimizeConfig::default();
    if let Some(epochs) = opts.epochs {
        config.num_epochs = Some(epochs);
    }
    let optimize = if opts.skip_optimize {
        json!({"skipped":true,"epochs":config.num_epochs,"ms":null,"weightsLen":null})
    } else {
        let optimize_started = Instant::now();
        let weights =
            compute_fsrs6_parameters(&converted.items, Some(&converted.card_ids), &config)?;
        let ms = round3(ms_since(optimize_started));
        json!({"skipped":false,"epochs":config.num_epochs,"ms":ms,"weightsLen":weights.len()})
    };
    let mode = if opts.latest { "latest" } else { "rowid" };
    Ok(json!({
        "benchmark":"fsrs6-training",
        "model":"FSRS-6",
        "rowsRequested":opts.rows,
        "cursorRows":pulled.rows.len(),
        "cards":card_count,
        "pageSize":opts.page_size,
        "mode":mode,
        "sinceMs":0,
        "deck":opts.deck.as_deref(),
        "seedMs":round3(seed_ms),
        "cursor":{"pages":pulled.pages,"rows":pulled.rows.len(),
            "wallMs":round3(pulled.wall_ms),"callMs":round3(pulled.call_ms)},
        "csv":{"bytes":csv_bytes,"ms":round3(csv_ms)},
        "convert":{"items":converted.items.len(),"cardIds":converted.card_ids.len(),"ms":round3(convert_ms)},
        "optimize":optimize,
        "totalMs":round3(ms_since(started)),
    }))
}

fn main() -> Result<()> {
    let opts = parse_args()?;
    let dir = std::env::temp_dir().join(format!("kn-training-bench-{}", uuid::Uuid::new_v4()));
    let result = run(&opts, &dir);
    let cleanup = fs::remove_dir_all(&dir);
    let report = result?;
    cleanup?;
    println!("{}", serde_json::to_string_pretty(&report)?);
    Ok(())
}
