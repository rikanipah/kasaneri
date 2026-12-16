const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { Worker } = require('node:worker_threads');
const {
  Repository, StudyService, DatabaseClient, ContentJournal, makeContentVersion, migrateNodePriorityV48,
} = require('../dist/storage-test.cjs');

const folder = { id: 'd02-dir', kind: 'folder', parentId: null, sourceId: null, title: '优先度目录', content: '', answer: '', anchor: null, position: 1, priority: 2 };
const node = (id, priority, parentId = folder.id, sourceId = null) =>
  ({ id, kind: 'topic', parentId, sourceId, title: id, content: '本地合成正文', answer: '', anchor: null, position: 2, priority });
const ids = ['d02-legacy0', 'd02-legacy1', 'd02-legacy5', 'd02-legacy9', 'd02-legacyNull'];
const input = [0, 1, 5, 9, null];
const mapShape = [10, 9, 5, 1, 5];
const capture = value => JSON.parse(JSON.stringify(value));
function fixture() {
  const dir = join(mkdtempSync(join(tmpdir(), 'kasaneri-d02-')), 'library');
  const db = open(dir);
  db.importData([folder, ...ids.map((id, i) =>
    i === 4 ? node(id, input[i], ids[0], ids[0]) : node(id, input[i]))], 'D02 fixture');
  return { dir, db };
}
function open(dir) { return new Repository(dir, join(dir, '../trash')); }
function migrate(db) { return migrateNodePriorityV48?.(db) ?? false; }
function readPriorities(db) { return ids.map(id => db.getNode(id).priority); }
function set(db, id, priority) { db.query('UPDATE nodes SET priority=? WHERE id=?').run(priority, id); }
function priorityFromJournal(journal, id) { return journal.inspect(id).heads[0]; }
function openWorker(dir) {
  return new DatabaseClient(new Worker(resolve(__dirname, '../dist/worker.cjs'), {
    workerData: { libraryDir: dir, trashDir: join(dir, '../trash'), contentSync: true },
  }), () => {}, 8000);
}

test('SQLite 原位映射五档：不改节点、历史、内容版本和计数，新 0 重试保持 0', async t => {
  const { dir, db: original } = fixture();
  let db = original;
  t.after(() => db.close());
  const study = await StudyService.create(db, () => 1767000000000);
  const first = study.startDeck(folder.id, 'reading');
  assert(first.item);
  study.grade({ sessionId: first.sessionId, token: first.item.token, revision: first.item.revision, action: 'read' });
  db.db.exec('CREATE INDEX idx_nodes_tree_cover ON nodes(parent_id,position,id,priority)');
  const journal = new ContentJournal(db);
  const initial = journal.captureDirty();
  // 保留一个真实「后续待抓取」的变更，迁移不得新增或抹掉脏状态。
  db.rename(ids[2], '待抓取的标题');
  const sqls = [
    'SELECT rowid,id,parent_id,source_id,folder_id,revision,kind,title,content,answer,anchor,position,created_at,updated_at,deleted_at FROM nodes ORDER BY id',
    'SELECT * FROM hist.reading_log ORDER BY event_id',
    'SELECT * FROM reading_state ORDER BY node_id', 'SELECT * FROM reading_due_day_totals ORDER BY folder_id,due_day',
    'SELECT * FROM sync_content_versions ORDER BY version_id', 'SELECT * FROM sync_content_dirty ORDER BY node_id',
    "SELECT sql FROM sqlite_schema WHERE name IN ('idx_nodes_tree_light','idx_nodes_tree_cover','sync_content_update') ORDER BY name",
  ];
  function snapshot() { return sqls.map(sql => capture(db.query(sql).all())); }
  const before = snapshot();
  assert.deepEqual(readPriorities(db), input);
  assert.equal(migrate(db), true);
  assert.deepEqual(readPriorities(db), mapShape);
  assert.deepEqual(snapshot(), before);
  assert.equal(db.query('PRAGMA user_version').get().user_version, 47);
  assert.equal(db.query('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.deepEqual(db.query('PRAGMA foreign_key_check').all(), []);
  assert.equal(db.query('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.equal(db.query("SELECT 1 AS present FROM sqlite_schema WHERE name='idx_nodes_abs_priority'").get(), undefined);
  const plan = db.query("EXPLAIN QUERY PLAN SELECT id FROM nodes WHERE deleted_at IS NULL AND kind<>'folder' ORDER BY priority DESC,id").all();
  assert(plan.some(row => /idx_nodes_priority_desc/.test(row.detail)), JSON.stringify(plan));
  db.close();
  db = open(dir);
  assert(db.ascendingTodoPriority);
  const nextJournal = new ContentJournal(db);
  const changed = nextJournal.captureDirty();
  assert.deepEqual(changed.map(version => version.nodeId), [ids[2]]);
  assert.equal(changed[0].value.priorityScale, 'ascending-v1');
  for (const untouched of ids.filter(id => id !== ids[2])) {
    assert.equal(priorityFromJournal(nextJournal, untouched).id, initial.find(version => version.nodeId === untouched).id);
  }
  const clean = nextJournal.prepareFullSync();
  assert.equal(clean.captured, 0, '升级后全量核对不会平白分叉');
  set(db, ids[0], 0);
  assert.equal(migrate(db), false);
  assert.equal(readPriorities(db)[0], 0);
  assert.throws(() => set(db, ids[0], -1), /CHECK/i);
  assert.throws(() => set(db, ids[0], 11), /CHECK/i);
  assert.throws(() => set(db, ids[0], 4.5), /CHECK/i);
  assert.throws(() => set(db, ids[0], '四'), /CHECK/i);
  db.close();
  db = open(dir);
  assert.equal(readPriorities(db)[0], 0);
});

test('外层 D07 中断整批回滚，旧库异常小数中止且不吞数据，修正后可以重试', t => {
  const { db } = fixture();
  t.after(() => db.close());
  const schema = () => db.query("SELECT name,sql FROM sqlite_schema WHERE tbl_name='nodes' ORDER BY name").all();
  const before = schema();
  const fail = Error('测试：模拟迁移后下一阶段失败');
  assert.throws(() => db.transaction(() => { assert.equal(migrate(db), true); throw fail; }), error => error === fail);
  assert.deepEqual(schema(), before);
  assert.deepEqual(readPriorities(db), input);
  assert.throws(() => set(db, ids[0], 10), /CHECK/i, '已回退到旧 CHECK');
  set(db, ids[2], 4.5); // v47 CHECK 接受异常小数，不应被升级静默取整。
  assert.throws(() => migrate(db), /CHECK/i);
  assert.deepEqual(schema(), before);
  assert.equal(db.getNode(ids[2]).priority, 4.5);
  set(db, ids[2], 5);
  assert.equal(migrate(db), true);
  assert.deepEqual(readPriorities(db), mapShape);
  assert.deepEqual(db.query('PRAGMA foreign_key_check').all(), []);
});

test('真正的 Worker 保存 0/10、重开、无继承；在手卡不跳走且下一卡按改后的优先度', async t => {
  const { dir, db } = fixture();
  await StudyService.create(db);
  db.query('UPDATE reading_state SET enabled=1,due_at=0,buried_until=0').run();
  const oldMayNeverReady = db.query('SELECT count(*) AS n FROM reading_state WHERE eligible=1').get().n;
  assert(oldMayNeverReady >= ids.length);
  migrate(db);
  db.close();
  const worker = openWorker(dir);
  t.after(() => worker.close());
  const request = (action, body) => worker.request(action, body);
  await request('setPriority', { id: ids[0], priority: 0 });
  await request('setPriority', { id: ids[1], priority: 10 });
  for (const v of [-1, 11, 2.5, '10']) await assert.rejects(request('setPriority', { id: ids[1], priority: v }));
  assert.equal((await request('nodeStudy', { id: ids[1] })).effectivePriority, 10);
  assert.equal((await request('nodeStudy', { id: ids[0] })).effectivePriority, 0);
  // 同一文件夹与父卡的优先度不会被用于计算子卡优先度。
  await request('setPriority', { id: folder.id, priority: 10 });
  assert.equal((await request('nodeStudy', { id: ids[4] })).effectivePriority, 5);
  const newCard = await request('create', { parentId: folder.id, kind: 'topic', title: '现代默认值', content: '合成' });
  assert.equal((await request('nodeStudy', { id: newCard.node.id })).priority, 5);
  const start = await request('reviewStart', { mode: 'reading', folderId: folder.id });
  assert.equal(start.item.id, ids[1]);
  const { token, revision } = start.item;
  const current = await request('setPriority', { id: ids[1], priority: 0, reading: { sessionId: start.sessionId, token, revision, position: 7 } });
  assert.equal(current.item.id, start.item.id);
  assert.equal(current.item.token, token);
  await request('setPriority', { id: ids[2], priority: 10 });
  const next = await request('reviewGrade', { token, revision, sessionId: start.sessionId, action: 'later' });
  assert.equal(next.item.id, ids[2]);
  await worker.close();
  const restarted = openWorker(dir);
  t.after(() => restarted.close());
  assert.equal((await restarted.request('nodeStudy', { id: ids[1] })).effectivePriority, 0);
  assert.equal((await restarted.request('nodeStudy', { id: ids[2] })).priority, 10);
  assert.equal((await restarted.request('nodeStudy', { id: ids[4] })).effectivePriority, 5);
});

test('两座隔离库离线同步：旧版本哈希原样，新 0 与旧 0 同值不同义，乱序/重试/重启不回翻', t => {
  const a = fixture(), b = fixture();
  t.after(() => a.db.close());
  t.after(() => b.db.close());
  const oldA = new ContentJournal(a.db), oldB = new ContentJournal(b.db);
  const initial = oldA.captureDirty();
  assert.deepEqual(new Set(oldB.captureDirty().map(v => v.id)), new Set(initial.map(v => v.id)));
  const ancestor = initial.find(v => v.nodeId === ids[0]);
  a.db.rename(ids[0], '旧端单独发出的后继');
  const [oldZero] = oldA.captureDirty();
  assert.equal(oldZero.value.priority, 0);
  assert.equal(oldZero.value.priorityScale, undefined);
  migrate(b.db);
  b.db.close(); b.db = open(b.dir);
  let modern = new ContentJournal(b.db);
  modern.receive([oldZero, ancestor, oldZero, ancestor]);
  assert.equal(modern.applyPending()[0].result.status, 'applied');
  assert.equal(b.db.getNode(ids[0]).priority, 10);
  assert.equal(modern.readVersions([oldZero.id])[0].value.priority, 0);
  assert.deepEqual(modern.inspect(ids[0]).heads.map(x => x.id), [oldZero.id]);
  // 回复旧历史之后，再由新版编辑，产生明确带刻度的新 0。
  set(b.db, ids[0], 0);
  const [newZero] = modern.captureDirty();
  assert.equal(newZero.value.priority, 0);
  assert.equal(newZero.value.priorityScale, 'ascending-v1');
  assert.deepEqual(newZero.parents, [oldZero.id]);
  assert.notEqual(newZero.id, makeContentVersion(newZero.nodeId, newZero.parents, { ...newZero.value, priorityScale: undefined }).id);
  set(b.db, ids[0], 10);
  const [newTen] = modern.captureDirty();
  set(b.db, ids[0], 0);
  const [finalZero] = modern.captureDirty();
  const c = fixture();
  t.after(() => c.db.close());
  const oldC = new ContentJournal(c.db);
  oldC.captureDirty();
  migrate(c.db);
  c.db.close(); c.db = open(c.dir);
  let receiver = new ContentJournal(c.db);
  receiver.receive([finalZero, newTen, newZero]);
  assert.equal(receiver.applyPending()[0].result.reason, 'history');
  receiver.receive([newZero, oldZero, ancestor, newTen, finalZero, oldZero]);
  assert.equal(receiver.applyPending()[0].result.status, 'applied');
  assert.equal(c.db.getNode(ids[0]).priority, 0);
  // 新刻度 10 真正通过写节点，而不是仅落入内容版本日志。
  const core = initial.find(v => v.nodeId === ids[1]);
  const ten = makeContentVersion(ids[1], [core.id], { ...core.value, priorityScale: 'ascending-v1', priority: 10 });
  const bad = makeContentVersion(ids[1], [ten.id], { ...ten.value, priority: 11 });
  assert.throws(() => receiver.receive([ten, bad]));
  assert.deepEqual(receiver.missingVersionIds([ten.id, bad.id]), [ten.id, bad.id]);
  receiver.receive([ten]); receiver.applyPending();
  assert.equal(c.db.getNode(ids[1]).priority, 10);
  c.db.close(); c.db = open(c.dir); receiver = new ContentJournal(c.db);
  receiver.receive([oldZero, newZero, newTen, finalZero, ten, ancestor]);
  assert.deepEqual(receiver.applyPending(), []);
  assert.equal(c.db.getNode(ids[0]).priority, 0);
  assert.equal(c.db.getNode(ids[1]).priority, 10);
  assert.equal(receiver.readVersions([oldZero.id])[0].value.priority, 0);
  assert.equal(receiver.readVersions([newZero.id])[0].value.priorityScale, 'ascending-v1');
});
