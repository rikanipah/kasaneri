//! 单卡历史。只读当前库的三类索引，跨桥只传展示字段。
use crate::connection::map_sql_err;
use kn_kernel::{KnError, KnResult};
use rusqlite::Connection;
use serde_json::{json, Value};

fn unpack(value: &Value) -> Value {
    match value.as_str() {
        Some(raw) => serde_json::from_str(raw).unwrap_or_default(),
        None => value.clone(),
    }
}

fn enabled(v: &Value) -> bool {
    v.as_bool().unwrap_or_else(|| {
        v.as_i64().unwrap_or(0) != 0 || v.is_object() || v.is_string() && v != "" && v != "0"
    })
}

fn schedule_label(before: &Value, after: &Value, details: &Value) -> &'static str {
    let op = details["operation"].as_str().unwrap_or_default();
    let review = enabled(&before["review"]["enabled"]);
    let next = enabled(&after["review"]["enabled"]);
    let reading = enabled(&before["reading"]["enabled"]);
    let read_next = enabled(&after["reading"]["enabled"]);
    match op {
        "reset-todo" => "重置卡片待办数据",
        _ if enabled(&before["hold"]) != enabled(&after["hold"]) => {
            if enabled(&after["hold"]) {
                "留存判断"
            } else {
                "取消留存判断"
            }
        }
        _ if enabled(&before["buried"]) != enabled(&after["buried"]) => {
            if enabled(&after["buried"]) {
                "搁置"
            } else {
                "取消搁置"
            }
        }
        _ if details["action"] == "tags" => "状态变更",
        "reset-review" | "reset-review-data" => "重置卡片复习数据",
        "clear-algorithm-data" => "归零卡片所有算法历史",
        _ if review && !next && read_next => "待办暂停",
        _ if !review && next => {
            if !(op == "enroll-review" && enabled(&details["reset"]))
                && unpack(&before["review"]["state"])["reps"]
                    .as_i64()
                    .unwrap_or(0)
                    > 0
            {
                "返回复习"
            } else {
                "加入复习"
            }
        }
        _ if reading && !read_next => "暂停待办",
        _ if !reading && read_next => "恢复待办",
        _ => "排程变更",
    }
}

fn operation(row: &mut Value, before: &Value, envelope: &Value) -> bool {
    if enabled(&envelope["compensation"]) {
        return false;
    }
    let details = unpack(&envelope["details"]);
    let action = details["action"].as_str().unwrap_or_default();
    let local = envelope["operation"].as_str().unwrap_or_default();
    let label = match local {
        "priority" => "修改优先度",
        "excerpt" => "制卡后待评价",
        _ if action == "clear" => "归零卡片所有算法历史",
        _ if matches!(action, "queue" | "tags") => {
            schedule_label(before, &unpack(&envelope["schedule"]), &details)
        }
        _ => return false,
    };
    if let Some(id) = envelope["historyId"].as_str() {
        row["id"] = json!(id);
    }
    row["kind"] = json!(if matches!(local, "priority" | "excerpt") {
        "local"
    } else if action == "clear" {
        "clear"
    } else {
        "event"
    });
    row["category"] = json!(match details["category"].as_str() {
        _ if local == "excerpt" => "todo",
        Some("review") => "review",
        Some("todo") => "todo",
        _ => "operation",
    });
    row["label"] = json!(label);
    row["groupId"] = details["groupId"].clone();
    true
}

fn review(row: &mut Value, rating: i64, before: &Value, after: &Value, details: &Value) {
    row["kind"] = json!("review");
    row["rating"] = json!(rating);
    row["label"] = json!(match rating {
        1 => "重来",
        2 => "困难",
        3 => "良好",
        4 => "简单",
        _ => "复习评价",
    });
    row["intervalDays"] = if details["anki"].is_object() {
        json!(details["anki"]["ivl"]
            .as_f64()
            .map(|x| if x < 0.0 { -x / 86400.0 } else { x }))
    } else {
        json!(after["finalIntervalDays"]
            .as_f64()
            .or_else(|| after["scheduledDays"].as_f64()))
    };
    let stage = |v: &Value| -> Option<Value> {
        v.as_i64()
            .map(|n| json!(n))
            .or_else(|| v.as_f64().map(|n| json!(n)))
    };
    row["type"] = stage(&before["state"])
        .or_else(|| stage(&details["anki"]["type"]))
        .unwrap_or(Value::Null);
    row["seconds"] = if details["anki"].is_object() {
        json!(details["anki"]["time"].as_f64().unwrap_or(0.0) / 1000.0)
    } else {
        match details["durationMs"].as_f64() {
            Some(ms) => json!(ms / 1000.0),
            None => Value::Null,
        }
    };
    row["stability"] = after["stability"].clone();
    row["difficulty"] = after["difficulty"].clone();
    row["groupId"] = details["parentEventId"].clone();
}

pub(super) fn history(db: &Connection, args: &Value) -> KnResult<Value> {
    let id = args["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| KnError::InvalidInput("缺少卡片编码".into()))?;
    let filter = args["category"].as_str().unwrap_or("all");
    if !matches!(filter, "all" | "review" | "todo" | "operation") {
        return Err(KnError::InvalidInput("筛选条件无效".into()));
    }
    const MAX_SAFE: u64 = 9_007_199_254_740_991;
    let page = match args.get("offset") {
        None => None,
        Some(v) => {
            let offset = v
                .as_u64()
                .filter(|n| *n <= MAX_SAFE)
                .ok_or_else(|| KnError::InvalidInput("分页参数无效".into()))?;
            let limit = match args.get("limit") {
                None | Some(Value::Null) => 100,
                Some(v) => v
                    .as_u64()
                    .filter(|n| *n <= MAX_SAFE)
                    .ok_or_else(|| KnError::InvalidInput("分页参数无效".into()))?,
            };
            Some((offset, limit))
        }
    };
    let mut stmt=db.prepare_cached(
        "SELECT 'review',rowid,event_id,reviewed_at,undone_at,rating,before_state,after_state,details
         FROM hist.review_log WHERE node_id=?1
         UNION ALL SELECT 'todo',rowid,event_id,reviewed_at,undone_at,NULL,NULL,NULL,action
         FROM hist.reading_log WHERE node_id=?1 AND action<>'soon'
         UNION ALL SELECT 'operation',rowid,event_id,reviewed_at,undone_at,NULL,before_state,after_state,NULL
         FROM hist.study_operations WHERE node_id=?1 AND kind='schedule'
         AND session_id IN ('sync-schedule-v1','study-clear-v1','card-history-v1','sync-priority-v1')"
    ).map_err(map_sql_err)?;
    let mut cursor = stmt.query([id]).map_err(map_sql_err)?;
    let mut rows = Vec::new();
    let mut counts = json!({"review":0,"todo":0,"operation":0,"all":0});
    let mut push = |seq: i64, row: Value| {
        let category = row["category"].as_str().unwrap_or("operation");
        for key in ["all", category] {
            counts[key] = json!(counts[key].as_u64().unwrap_or(0) + 1);
        }
        if filter == "all" || filter == category {
            rows.push((seq, row));
        }
    };
    while let Some(r) = cursor.next().map_err(map_sql_err)? {
        let seq: i64 = r.get(1).map_err(map_sql_err)?;
        let category: String = r.get(0).map_err(map_sql_err)?;
        let event: String = r.get(2).map_err(map_sql_err)?;
        let at: i64 = r.get(3).map_err(map_sql_err)?;
        let undone = r.get::<_, Option<i64>>(4).map_err(map_sql_err)?.is_some();
        let mut row = json!({"id":event,"category":category,"at":at,"undone":undone,
            "kind":null,"rating":null,"intervalDays":null,"type":null,"stability":null,
            "difficulty":null,"seconds":null});
        let parse = |i: usize| -> KnResult<Value> {
            let raw: String = r.get(i).map_err(map_sql_err)?;
            Ok(serde_json::from_str(&raw).unwrap_or_default())
        };
        match category.as_str() {
            "review" => {
                let details = parse(8)?;
                review(
                    &mut row,
                    r.get(5).map_err(map_sql_err)?,
                    &parse(6)?,
                    &parse(7)?,
                    &details,
                );
                let effect = &details["leechEffect"];
                if enabled(&effect["previous"]["reviewEnabled"])
                    && (effect["after"]["reviewEnabled"] == false
                        || effect["after"]["reviewEnabled"] == 0)
                {
                    let mut leech = row.clone();
                    for key in [
                        "rating",
                        "intervalDays",
                        "stability",
                        "difficulty",
                        "type",
                        "seconds",
                    ] {
                        leech[key] = Value::Null;
                    }
                    leech["kind"] = json!("event");
                    leech["id"] = json!(format!("leech:{event}"));
                    leech["label"] = json!("难记卡待办暂停");
                    leech["groupId"] = json!(details["parentEventId"].as_str().unwrap_or(&event));
                    row["groupId"] = leech["groupId"].clone();
                    push(seq, leech);
                }
            }
            "todo" => {
                row["kind"] = json!("todo");
                row["label"] = json!(match r.get::<_, String>(8).map_err(map_sql_err)?.as_str() {
                    "read" => "读完",
                    "later" => "稍后",
                    "dismiss" => "完成",
                    _ => "待办记录",
                })
            }
            _ => {
                if !operation(&mut row, &parse(6)?, &parse(7)?) {
                    continue;
                }
            }
        }
        push(seq, row);
    }
    rows.sort_by(|(a, x), (b, y)| {
        y["at"]
            .as_i64()
            .cmp(&x["at"].as_i64())
            .then(b.cmp(a))
            .then_with(|| y["id"].as_str().cmp(&x["id"].as_str()))
    });
    if let Some((offset, limit)) = page {
        let total = counts[filter].as_u64().unwrap_or(0);
        let history: Vec<Value> = rows
            .into_iter()
            .skip(offset as usize)
            .take(limit as usize)
            .map(|(_, row)| row)
            .collect();
        return Ok(json!({"history": history, "total": total}));
    }
    let mut result = json!({"counts":counts});
    result["rows"] = Value::Array(rows.into_iter().map(|(_, row)| row).collect());
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn single_card_history_keeps_all_entries_and_ignores_compensation(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let path = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let lib = crate::connection::LibraryConn::open(&path, true)?;
        let db = &lib.conn;
        db.execute_batch("WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<501)
            INSERT INTO hist.reading_log SELECT 't'||i,'a',100,'read','{}','{}',NULL FROM n;
            INSERT INTO hist.reading_log VALUES ('other','b',200,'later','{}','{}',NULL),('skip','a',300,'soon','{}','{}',NULL);")?;
        for (id, data) in [
            ("priority", json!({"operation":"priority","historyId":"p"})),
            ("undo", json!({"operation":"priority","compensation":true})),
            ("excerpt", json!({"operation":"excerpt"})),
            (
                "reset",
                json!({"details":json!({"action":"queue","operation":"reset-review","groupId":"pair"}).to_string()}),
            ),
            (
                "join",
                json!({"details":json!({"action":"queue","operation":"enroll-review","category":"review","groupId":"pair"}).to_string(),
                            "schedule": json!({"review":{"enabled":1}}).to_string()}),
            ),
            ("clear", json!({"details":"{\"action\":\"clear\"}"})),
        ] {
            db.execute("INSERT INTO hist.study_operations VALUES (?1,'sync-schedule-v1','a','schedule',400,'{}',?2,500)",[id,&data.to_string()])?;
        }
        db.execute("INSERT INTO hist.review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details)
           VALUES ('r','a',200,1,'v','{}','{}',?1)",[json!({"leechEffect":{"previous":{"reviewEnabled":true},"after":{"reviewEnabled":false}}}).to_string()])?;
        let all = history(db, &json!({"id":"a"}))?;
        assert_eq!(
            all["counts"],
            json!({"all":508,"review":3,"operation":3,"todo":502})
        );
        assert_eq!(all["rows"][7]["id"], "t501");
        assert_eq!(all["rows"][507]["id"], "t1");
        let ops = history(db, &json!({"id":"a","category":"operation"}))?;
        assert_eq!(ops["counts"], all["counts"]);
        assert_eq!(ops["rows"][0]["label"], "归零卡片所有算法历史");
        assert_eq!(ops["rows"][1]["groupId"], "pair");
        assert_eq!(ops["rows"][1]["label"], "重置卡片复习数据");
        assert_eq!(ops["rows"][2]["id"], "p");
        assert_eq!(ops["rows"][2]["undone"], true);
        let reviews = history(db, &json!({"id":"a","category":"review"}))?;
        assert_eq!(reviews["rows"][0]["label"], "加入复习");
        assert_eq!(reviews["rows"][0]["groupId"], "pair");
        assert_eq!(reviews["rows"][1]["groupId"], "r");
        assert_eq!(reviews["rows"][2]["groupId"], "r");
        assert!(history(db, &json!({"id":"a","category":"unknown"})).is_err());
        drop(lib);
        std::fs::remove_dir_all(path)?;
        Ok(())
    }

    #[test]
    fn paginated_history_returns_page_and_category_total() -> Result<(), Box<dyn std::error::Error>>
    {
        let path = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let lib = crate::connection::LibraryConn::open(&path, true)?;
        let db = &lib.conn;
        db.execute_batch(
            "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<501)
            INSERT INTO hist.reading_log SELECT 't'||i,'a',100,'read','{}','{}',NULL FROM n;
            INSERT INTO hist.study_operations VALUES ('excerpt','sync-schedule-v1','a','schedule',400,'{}','{\"operation\":\"excerpt\"}',NULL);",
        )?;
        db.execute(
            "INSERT INTO hist.review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details)
             VALUES ('r','a',200,3,'v',?1,?2,?3)",
            [
                json!({"state":2}).to_string(),
                json!({"stability":1.5,"difficulty":5.0,"finalIntervalDays":3}).to_string(),
                json!({"durationMs":1500}).to_string(),
            ],
        )?;
        let first = history(
            db,
            &json!({"id":"a","category":"todo","offset":0,"limit":2}),
        )?;
        assert_eq!(first["total"], 502);
        assert_eq!(first["history"].as_array().map(Vec::len), Some(2));
        assert_eq!(first["history"][0]["id"], "excerpt");
        assert_eq!(first["history"][0]["kind"], "local");
        assert_eq!(first["history"][1]["id"], "t501");
        let tail = history(db, &json!({"id":"a","category":"todo","offset":501}))?;
        assert_eq!(tail["total"], 502);
        assert_eq!(tail["history"].as_array().map(Vec::len), Some(1));
        assert_eq!(tail["history"][0]["id"], "t1");
        let empty = history(db, &json!({"id":"a","category":"todo","offset":502}))?;
        assert_eq!(empty["history"], json!([]));
        assert_eq!(empty["total"], 502);
        let all = history(db, &json!({"id":"a","offset":0,"limit":1}))?;
        assert_eq!(all["total"], 503);
        assert_eq!(all["history"].as_array().map(Vec::len), Some(1));
        let reviews = history(db, &json!({"id":"a","category":"review","offset":0}))?;
        assert_eq!(reviews["total"], 1);
        let review = &reviews["history"][0];
        assert_eq!(review["kind"], "review");
        assert_eq!(review["type"], 2);
        assert_eq!(review["seconds"], 1.5);
        assert_eq!(review["rating"], 3);
        assert_eq!(review["intervalDays"], 3.0);
        assert!(history(db, &json!({"id":"a","offset":-1})).is_err());
        assert!(history(db, &json!({"id":"a","offset":1.5})).is_err());
        assert!(history(db, &json!({"id":"a","offset":0,"limit":-1})).is_err());
        drop(lib);
        std::fs::remove_dir_all(path)?;
        Ok(())
    }
}
