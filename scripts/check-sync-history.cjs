/** 双库只读核查。只读发送端现存关系事件与接收端回执，不接入任何业务写入接口。 */
'use strict';
const { DatabaseSync } = require('node:sqlite');
const { pathToFileURL } = require('node:url');
const { lstatSync, realpathSync } = require('node:fs');
const { join } = require('node:path');

const usage = `node scripts/check-sync-history.cjs --from <发送副本目录> --to <接收副本目录> --sender <发送设备编号> [--sample <1..100> | --list]
仅限同一配对资料库的两份已关闭 V48 离线副本。目录应包含 library.sqlite 和 history.sqlite。
发送设备编号取自原同步设备标识 sync-device-id，不是资料库名。反向核查请对换目录和发送设备。
默认仅输出游标和数量。--sample 附加至多指定数量的疑似遗漏事件编号、流序号、类型与开关状态。
--list 与 --sample 互斥，按发送端流序号列出全部候选，仅含 seq 和 id。仅输出到标准输出。
仅在退出码为 0、JSON 完整且 candidates 长度与 candidate 计数一致时采信清单。候选不代表已确认漏收。
candidate 为疑似遗漏，received 为已收，receipt 为已回执，pending 为已暂存，blocked 为端点未就绪，
superseded 为已被更新，no-original 为没有原件的记忆流编号，无法确认类型。未列出的计数为零。
退出码 0 表示完成，1 表示参数或副本无效，2 表示游标未知或超前。无写入、重发或重置功能。`;

class InputError extends Error {}
function frozen(dir) {
  const root = realpathSync(dir);
  const files = [];
  for (const name of ['library.sqlite', 'history.sqlite', 'fts.sqlite']) {
    const file = join(root, name);
    const state = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!state && name === 'fts.sqlite') continue;
    if (!state?.isFile() || state.size === 0n) throw new InputError('副本缺少常规数据库文件。');
    if (['-wal', '-shm', '-journal'].some(s => lstatSync(file + s, { throwIfNoEntry: false }))) {
      throw new InputError('检测到数据库旁文件，请使用已关闭且完整的离线副本。');
    }
    files.push({ file, dev: state.dev, ino: state.ino, size: state.size, mtime: state.mtimeNs });
  }
  return files;
}

function inspect(db, alias, files) {
  db.prepare('ATTACH DATABASE ? AS ' + alias).run(pathToFileURL(files[0].file).href + '?mode=ro&immutable=1');
  if (db.prepare('PRAGMA ' + alias + '.user_version').get().user_version !== 48)
    throw new InputError('仅支持 V48 离线副本。');
  if (db.prepare('PRAGMA ' + alias + '.quick_check(1)').get().quick_check !== 'ok')
    throw new InputError('副本完整性检查失败。');
  const tables = [
    'nodes',
    'settings',
    'sync_op_stream',
    'sync_op_peer_cursor',
    'memory_events',
    'retired_memory_events',
    'sync_discarded_events',
    'sync_content_pending',
  ];
  const n = db
    .prepare(`SELECT count(*) n FROM ${alias}.sqlite_schema WHERE type='table'
    AND name IN (SELECT value FROM json_each(?))`)
    .get(JSON.stringify(tables)).n;
  if (n !== tables.length) throw new InputError('副本缺少同步记录表。');
}

function check(from, to, device, limit = 0) {
  return scan(from, to, device, limit, false).next().value;
}

function* scan(from, to, device, limit, list) {
  if (
    typeof device !== 'string' ||
    !device.trim() ||
    device.length > 200 ||
    device.trim() !== device ||
    /[\x00-\x1f]/.test(device)
  )
    throw new InputError('发送设备编号无效。');
  if (!Number.isInteger(limit) || limit < 0 || limit > 100) throw new InputError('样本数量无效。');
  const a = frozen(from),
    b = frozen(to);
  if (a[0].file === b[0].file || (a[0].dev === b[0].dev && a[0].ino === b[0].ino))
    throw new InputError('必须使用两份不同的离线副本。');
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY;');
    inspect(db, 'a', a);
    inspect(db, 'b', b);
    const report = yield* compare(db, device, limit, list);
    for (const [dir, files] of [
      [from, a],
      [to, b],
    ]) {
      const after = frozen(dir);
      if (files.length !== after.length || files.some((f, i) => Object.keys(f).some(key => f[key] !== after[i][key])))
        throw new InputError('核查期间副本发生变化，已放弃结果。');
    }
    return report;
  } finally {
    db.close();
  }
}

function* compare(db, device, limit, list) {
  const id = db.prepare("SELECT json_extract(value,'$') id FROM a.settings WHERE key='syncOpIndexId'").get()?.id;
  const cursor =
    typeof id === 'string' &&
    id.length > 0 &&
    db.prepare('SELECT seq FROM b.sync_op_peer_cursor WHERE device_id=? AND index_id=?').get(device, id)?.seq;
  if (!Number.isSafeInteger(cursor) || cursor < 0) return { status: 'unknown-cursor' };
  if (cursor > db.prepare('SELECT COALESCE(MAX(seq),0) n FROM a.sync_op_stream').get().n)
    return { status: 'cursor-ahead' };
  const endpoint = ['a', 'b'].map(alias =>
    db.prepare(`SELECT
      EXISTS(SELECT 1 FROM ${alias}.nodes WHERE id=?1 AND deleted_at IS NULL) live,
      EXISTS(SELECT 1 FROM ${alias}.sync_content_pending WHERE node_id=?1) pending`),
  );
  const newer = ['a', 'b'].map(alias =>
    db.prepare(`SELECT 1 FROM ${alias}.memory_events
      WHERE scope=? AND a_id=? AND b_id=? AND (scope<>'relation' OR COALESCE(json_extract(payload,'$.kind'),'memory')=?)
      AND (updated_at,event_id)>(?,?) LIMIT 1`),
  );
  const stats = {},
    sample = [];
  const events = db.prepare(`SELECT s.seq,s.event_id id,m.scope,m.state,m.updated_at,m.a_id,m.b_id,
      COALESCE(json_extract(m.payload,'$.kind'),'memory') kind,
      CASE
        WHEN m.event_id IS NULL THEN 'no-original'
        WHEN EXISTS(SELECT 1 FROM b.memory_events WHERE event_id=s.event_id) THEN 'received'
        WHEN EXISTS(SELECT 1 FROM b.retired_memory_events WHERE event_id=s.event_id)
          OR EXISTS(SELECT 1 FROM b.sync_discarded_events WHERE event_id=s.event_id) THEN 'receipt'
        WHEN EXISTS(SELECT 1 FROM b.settings WHERE key='syncPendingOp:'||s.event_id) THEN 'pending'
      END reason
      FROM a.sync_op_stream s LEFT JOIN a.memory_events m USING(event_id)
      WHERE s.kind='memory' AND s.seq<=? AND (m.event_id IS NULL OR m.scope IN ('relation','prerequisite'))
      ORDER BY s.seq`);
  for (const row of events.iterate(cursor)) {
    if (
      row.scope &&
      (!/^memory:[\w:-]{1,73}$/.test(row.id) ||
        !['on', 'off'].includes(row.state) ||
        !Number.isSafeInteger(row.updated_at) ||
        row.updated_at <= 0 ||
        !row.a_id ||
        !row.b_id ||
        row.a_id === row.b_id)
    )
      throw new InputError('关系事件记录无效，已放弃结果。');
    let reason = row.reason;
    if (!reason) {
      const ids = [row.a_id, row.b_id];
      if (newer.some(q => q.get(row.scope, ...ids, row.kind, row.updated_at, row.id))) reason = 'superseded';
      else if (
        endpoint.some(q =>
          ids.some(key => {
            const state = q.get({ 1: key });
            return !state.live || state.pending;
          }),
        )
      )
        reason = 'blocked';
      else reason = 'candidate';
    }
    stats[reason] = (stats[reason] || 0) + 1;
    if (list && reason === 'candidate') yield { seq: row.seq, id: row.id };
    if (reason === 'candidate' && sample.length < limit) {
      const { id, scope, seq, state } = row;
      sample.push({ id, scope, seq, state });
    }
  }
  return {
    status: 'ok',
    cursor,
    stats,
    ...(limit ? { sample, truncated: (stats.candidate || 0) > sample.length } : {}),
  };
}
module.exports = { check };

// 按块输出并等待下游。两份副本通过结束校验后才补齐统计字段和 JSON 尾部。
function* listChunks(from, to, device) {
  const rows = scan(from, to, device, 0, true);
  let count = 0;
  let chunk = '{"candidates":[';
  try {
    for (;;) {
      const next = rows.next();
      if (next.done) {
        const report = next.value;
        if (report.status !== 'ok') {
          process.exitCode = 2;
          yield JSON.stringify(report) + '\n';
          return;
        }
        if ((report.stats.candidate ?? 0) !== count) throw new InputError('核查计数不一致，已放弃结果。');
        yield chunk + '],' + JSON.stringify(report).slice(1) + '\n';
        return;
      }
      chunk += (count++ ? ',' : '') + JSON.stringify(next.value);
      if (chunk.length >= 16384) {
        yield chunk;
        chunk = '';
      }
    }
  } finally {
    rows.return();
  }
}

async function run(args) {
  if (args.length === 1 && args[0] === '--help') return console.log(usage);
  const values = new Map();
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === '--list' && !values.has(key)) {
      values.set(key, true);
      continue;
    }
    const value = args[++i];
    if (
      !['--from', '--to', '--sender', '--sample'].includes(key) ||
      values.has(key) ||
      !value ||
      value.startsWith('--')
    )
      throw new InputError(usage);
    values.set(key, value);
  }
  if (!values.has('--from') || !values.has('--to') || !values.has('--sender')) throw new InputError(usage);
  const sample = values.get('--sample');
  if (values.has('--list')) {
    if (sample) throw new InputError(usage);
    const { pipeline } = require('node:stream/promises');
    await pipeline(listChunks(values.get('--from'), values.get('--to'), values.get('--sender')), process.stdout);
    return;
  }
  if (sample && !/^(?:[1-9][0-9]?|100)$/.test(sample)) throw new InputError(usage);
  const result = check(values.get('--from'), values.get('--to'), values.get('--sender'), Number(sample || 0));
  console.log(JSON.stringify(result));
  if (result.status !== 'ok') process.exitCode = 2;
}
if (require.main === module) {
  run(process.argv.slice(2)).catch(error => {
    console.error(error instanceof InputError ? error.message : '无法只读核查，请检查目录、数据库完整性与读取权限。');
    process.exitCode = 1;
  });
}
