/** 真实推送与主动评价共用事件账本，额度在撤销、重开、日切时按有效推送卡重算。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { openLibraryV48, StudyService, DeckProfiles } = require('../dist/storage-test.cjs');

test('只读连接可统计额度、计算被锁数量并按流式候选生成复习队列', async t => {
  const root = mkdtempSync(join(tmpdir(), 'quota-reader-'));
  let db;
  t.after(() => {
    db?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const now = Date.now() + 60000;
  db = (await openLibraryV48(join(root, 'data'), join(root, 'backup'), now)).repository;
  const study = await StudyService.create(db, () => now);
  const parentId = db.create({ kind: 'folder', title: '只读队列' }).node.id;
  await study.hierarchyChanged();
  const ids = Array.from({ length: 3 }, (_, index) => {
    const { id } = db.create({ kind: 'cloze', parentId, title: '队列' + index }).node;
    study.register(id);
    study.setEnabled(id, true);
    return id;
  });
  const output = require('esbuild').buildSync({
    entryPoints: [join(__dirname, '../src/study/queue/index.ts')],
    platform: 'node', format: 'cjs', bundle: true, packages: 'external', write: false,
  });
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', output.outputFiles[0].text)(mod, mod.exports, require);
  const { buildQueue, dailySlots, reviewQueueCounts } = mod.exports;
  const settings = { ...study.config().settings, newPerDay: 3, reviewPerDay: 5, readingPerDay: 2 };
  const context = {
    repository: { query: sql => db.query(sql) },
    settings, profiles: new DeckProfiles(db, settings), now: () => now,
    active: () => ({ mode: 'cards', folderId: null }),
    blockedJson: () => JSON.stringify([ids[1]]),
  };
  db.db.exec('PRAGMA query_only=ON');
  try {
    assert.deepEqual(dailySlots(context, 'all').get(null), { new: 3, review: 5, reading: 2 });
    const count = blocked => [...reviewQueueCounts(context, blocked, 0).direct.values()]
      .reduce((total, row) => total + row.new, 0);
    assert.equal(count('[]'), 3);
    assert.equal(count(context.blockedJson()), 2);
    assert.deepEqual(buildQueue(context).sort(), [ids[0], ids[2]].sort());
    assert.equal(db.query('PRAGMA query_only').get().query_only, 1);
  } finally {
    db.db.exec('PRAGMA query_only=OFF');
  }
});

test('待办额度重开后保留，撤销释放，满额可主动处理，04:00 重新计数', async t => {
  const root = mkdtempSync(join(tmpdir(), 'todo-quota-'));
  const boundary = new Date(2026, 11, 16, 4).getTime();
  let now = boundary - 60_000,
    db,
    study;
  t.after(() => {
    db?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  async function reopen() {
    db?.close();
    db = (await openLibraryV48(join(root, 'data'), join(root, 'backup'), now)).repository;
    study = await StudyService.create(db, () => now);
  }
  await reopen();
  const cfg = study.config();
  await study.saveConfig({
    ...cfg,
    settings: { ...cfg.settings, dayStartHour: 4, readingPerDay: 2, newCardWaitDays: 0 },
  });
  const parentId = db.create({ kind: 'folder', title: '额度' }).node.id;
  await study.hierarchyChanged();
  const ids = Array.from({ length: 9 }, (_, i) => {
    const { id } = db.create({ kind: 'topic', parentId, title: '卡' + i }).node;
    study.register(id);
    return id;
  });
  const start = () => study.start(null, 'reading');
  const grade = ({ sessionId, item }, action) =>
    study.grade({ sessionId, token: item.token, revision: item.revision, action });
  const active = id => study.focus(id, 'reading');
  const rows = () =>
    db
      .query(`SELECT node_id, json_extract(after_state,'$.source') AS source
    FROM reading_log WHERE undone_at IS NULL ORDER BY rowid`)
      .all();
  const first = start();
  const shifted = grade(first, 'soon');
  assert.notEqual(shifted.item.id, first.item.id);
  assert.equal(shifted.counts.readingDue, 2);
  assert.equal(rows().length, 0);
  assert.equal(grade(shifted, 'read').counts.readingDue, 1);
  const manual = ids.find(id => id !== shifted.item.id);
  for (const action of ['later', 'read']) {
    now++;
    assert.equal(grade(active(manual), action).counts.readingDue, 1);
  }
  await reopen();
  const second = start();
  assert.equal(second.counts.readingDue, 1);
  assert.equal(grade(second, 'later').item, null);
  const undone = study.undo(second.item.token, second.sessionId);
  assert.equal(undone.counts.readingDue, 1);
  assert.equal(undone.item.id, second.item.id);
  await reopen();
  const remaining = start();
  assert.equal(remaining.counts.readingDue, 1);
  const full = grade(remaining, 'dismiss');
  assert.equal(full.item, null);
  assert.equal(full.counts.readingDue, 0);
  const spare = ids.find(id => !rows().some(row => row.node_id === id));
  assert.equal(grade(active(spare), 'later').item, null);
  assert.deepEqual(
    rows().map(row => row.source),
    ['push', 'tree', 'tree', 'push', 'tree'],
  );
  now = boundary - 1;
  await reopen();
  assert.equal(start().item, null);
  now = boundary;
  const fresh = study.refresh('reading');
  assert.equal(fresh.counts.readingDue, 2);
  assert.equal(grade(fresh, 'read').counts.readingDue, 1);
  await reopen();
  assert.equal(start().counts.readingDue, 1);
});
