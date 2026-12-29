//! 统一内置 SQLite 底层查询与事务执行桥（支持 BLOB/NULL/INT/REAL/TEXT 完整保真，供 PC SqlCore 与双端存储层共用）。
use kn_kernel::{KnError, KnResult};
use rusqlite::types::{Value, ValueRef};
use rusqlite::{params_from_iter, Connection};
use serde::{Deserialize, Serialize};

use crate::connection::map_sql_err;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "t", content = "v")]
pub enum SqlParam {
    Null,
    Int(i64),
    Real(f64),
    Text(String),
    Blob(Vec<u8>),
}

impl From<SqlParam> for Value {
    fn from(p: SqlParam) -> Self {
        match p {
            SqlParam::Null => Value::Null,
            SqlParam::Int(i) => Value::Integer(i),
            SqlParam::Real(f) => Value::Real(f),
            SqlParam::Text(s) => Value::Text(s),
            SqlParam::Blob(b) => Value::Blob(b),
        }
    }
}

fn value_ref_to_param(v: ValueRef<'_>) -> SqlParam {
    match v {
        ValueRef::Null => SqlParam::Null,
        ValueRef::Integer(i) => SqlParam::Int(i),
        ValueRef::Real(f) => SqlParam::Real(f),
        ValueRef::Text(bytes) => SqlParam::Text(String::from_utf8_lossy(bytes).into_owned()),
        ValueRef::Blob(bytes) => SqlParam::Blob(bytes.to_vec()),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlRunOutcome {
    pub changes: usize,
    pub last_insert_rowid: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlRowsOutcome {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<SqlParam>>,
}

pub fn sql_exec(conn: &Connection, sql: &str) -> KnResult<()> {
    conn.execute_batch(sql).map_err(map_sql_err)
}

pub fn sql_run(conn: &Connection, sql: &str, params: Vec<SqlParam>) -> KnResult<SqlRunOutcome> {
    let mut stmt = conn.prepare_cached(sql).map_err(map_sql_err)?;
    let vals: Vec<Value> = params.into_iter().map(Value::from).collect();
    let changes = stmt
        .execute(params_from_iter(vals.iter()))
        .map_err(map_sql_err)?;
    Ok(SqlRunOutcome {
        changes,
        last_insert_rowid: conn.last_insert_rowid(),
    })
}

pub fn sql_query_all(
    conn: &Connection,
    sql: &str,
    params: Vec<SqlParam>,
    single_row: bool,
) -> KnResult<SqlRowsOutcome> {
    let mut stmt = conn.prepare_cached(sql).map_err(map_sql_err)?;
    let columns: Vec<String> = stmt.column_names().map(str::to_string).collect();
    let col_count = columns.len();
    let vals: Vec<Value> = params.into_iter().map(Value::from).collect();
    let mut rows_iter = stmt
        .query(params_from_iter(vals.iter()))
        .map_err(map_sql_err)?;
    let mut rows = Vec::new();
    while let Some(row) = rows_iter.next().map_err(map_sql_err)? {
        let mut cells = Vec::with_capacity(col_count);
        for idx in 0..col_count {
            let v = row.get_ref(idx).map_err(map_sql_err)?;
            cells.push(value_ref_to_param(v));
        }
        rows.push(cells);
        if single_row {
            break;
        }
    }
    Ok(SqlRowsOutcome { columns, rows })
}

pub fn sql_is_in_transaction(conn: &Connection) -> bool {
    !conn.is_autocommit()
}

pub fn sql_open_single_file(path: &str, read_only: bool) -> KnResult<Connection> {
    let flags = if read_only {
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY
    } else {
        rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE | rusqlite::OpenFlags::SQLITE_OPEN_CREATE
    };
    let conn = Connection::open_with_flags(path, flags).map_err(map_sql_err)?;
    conn.busy_timeout(std::time::Duration::from_millis(10_000))
        .map_err(map_sql_err)?;
    Ok(conn)
}

pub fn sql_set_stmt_cache_capacity(conn: &Connection, capacity: usize) -> KnResult<()> {
    if capacity == 0 {
        return Err(KnError::InvalidInput("语句缓存容量必须大于 0".to_string()));
    }
    conn.set_prepared_statement_cache_capacity(capacity);
    Ok(())
}
