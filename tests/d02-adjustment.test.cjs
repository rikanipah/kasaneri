const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, cpSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { tmpdir } = require('node:os');
const { Worker } = require('node:worker_threads');
const {
  Repository, ContentJournal, StudyService, DatabaseClient, collectSyncOps, migrateNodePriorityV48,
} = require('../dist/storage-test.cjs');

test('优先度换档绑定同一评价，先收内容或先收评价均收敛，旧换档不覆盖后续评价', async () => {
  const base = mkdtempSync(join(tmpdir(), 'priority-adjustment-'));
  const a = join(base, 'source'), b = join(base, 'same'), c = join(base, 'delayed'), id = 'child';
  const open = dir => new Repository(dir, join(base, 'trash'));
  const state = db => ({
    priority: db.getNode(id).priority,
    ...db.query('SELECT due_at,interval_ms,reps FROM reading_state WHERE node_id=?').get(id),
    adjustment: db.getSetting('todoAdjustment:' + id),
  });
  let db = open(a);
  const common = { sourceId: null, content: '合成', answer: '', anchor: null, position: 1 };
  db.importData([
    { ...common, id: 'folder', kind: 'folder', title: '目录', parentId: null, priority: 5 },
    { ...common, id, kind: 'topic', title: '测试', parentId: 'folder', priority: 9 },
  ], 'synthetic');
  migrateNodePriorityV48(db);
  db.close();
  db = open(a);
  let now = Date.UTC(2025, 1, 20, 8);
  let study = await StudyService.create(db, () => now);
  db.query('UPDATE reading_state SET due_at=0,enabled=1,buried_until=0 WHERE node_id=?').run(id);
  new ContentJournal(db).captureDirty();
  for (let i = 0; i < 6; i++) {
    const { sessionId, item } = study.startDeck('folder', 'reading');
    assert.equal(item.id, id);
    study.grade({ sessionId, token: item.token, revision: item.revision, action: 'read' });
    if (i < 5) now = state(db).due_at + 10000;
    if (i === 4) {
      db.close();
      cpSync(a, c, { recursive: true });
      db = open(a);
      study = await StudyService.create(db, () => now);
    }
  }
  const old = state(db);
  db.close();
  cpSync(a, b, { recursive: true });
  db = open(a);
  const source = await StudyService.create(db, () => now);
  source.setPriority(id, 10);
  const expected = state(db);
  assert.notEqual(expected.due_at, old.due_at);
  const versions = new ContentJournal(db).captureDirty();
  const change = versions.find(v => v.nodeId === id);
  assert.equal(change.value.todoAdjustment.event, expected.adjustment.event);
  const ops = collectSyncOps(db, [expected.adjustment.event]);
  assert.equal(ops.length, 1);
  db.close();
  const same = open(b);
  try {
    const journal = new ContentJournal(same);
    const altered = structuredClone(change);
    altered.value.todoAdjustment.due++;
    assert.throws(() => journal.receive([altered]));
    journal.receive(versions);
    journal.applyPending();
    assert.deepEqual(state(same), expected);
    const revision = () => same.query('SELECT revision FROM reading_state WHERE node_id=?').get(id).revision;
    const previous = revision();
    journal.receive(versions);
    journal.applyPending();
    assert.equal(revision(), previous);
  } finally { same.close(); }

  const client = new DatabaseClient(new Worker(resolve(__dirname, '../dist/worker.cjs'), {
    workerData: { libraryDir: c, trashDir: join(base, 'trash'), contentSync: true },
  }), () => {}, 8000);
  try {
    await client.request('syncContentReceive', { versions });
    await client.request('syncContentApply', {});
    await client.request('syncApplyOps', { ops });
    await client.request('syncApplyOps', { ops });
  } finally { await client.close(); }
  const delayed = open(c);
  try {
    assert.deepEqual(state(delayed), expected);
    const next = await StudyService.create(delayed, () => expected.due_at + 1000);
    const { sessionId, item } = next.startDeck('folder', 'reading');
    next.grade({ sessionId, token: item.token, revision: item.revision, action: 'later' });
    const after = state(delayed);
    new ContentJournal(delayed).receive(versions);
    new ContentJournal(delayed).applyPending();
    assert.deepEqual(state(delayed), after);
  } finally { delayed.close(); }
});

test('04-02 优先度换档边界（0/10/未设/已到期/未来到期/坏历史）与第二次写失败整事务回滚、重试只生效一次且当前卡不跳走', async t => {
  const fs = require('node:fs');
  const base = mkdtempSync(join(tmpdir(), 'priority-0402-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 }));
  const dir = join(base, 'lib');
  const open = () => new Repository(dir, join(base, 'trash'));
  let db = open();
  let now = Date.UTC(2026, 2, 10, 8);
  const common = { sourceId: null, content: '正文', answer: '', anchor: null, position: 1 };
  db.importData(
    [
      { ...common, id: 'f0402', kind: 'folder', title: '目录', parentId: null, priority: 5 },
      { ...common, id: 'c-future', kind: 'topic', title: '未来卡', parentId: 'f0402', priority: 2, position: 1 },
      { ...common, id: 'c-due', kind: 'topic', title: '已到期卡', parentId: 'f0402', priority: 8, position: 2 },
      { ...common, id: 'c-bad', kind: 'topic', title: '坏历史卡', parentId: 'f0402', priority: 5, position: 3 },
    ],
    '0402-fixture',
  );
  migrateNodePriorityV48(db);
  db.close();
  db = open();
  try {
    const study = await StudyService.create(db, () => now);
    for (const id of ['c-future', 'c-due', 'c-bad']) {
      db.query('UPDATE reading_state SET due_at=?, enabled=1, buried_until=0 WHERE node_id=?').run(now - 1000, id);
    }
    study.invalidate();

    // 推进 c-future（先置为 V48 最低档 0）产生明显的多日未来到期周期
    study.setPriority('c-future', 0);
    for (let i = 0; i < 6; i++) {
      const s = study.startDeck('f0402', 'reading');
      const f = study.focus('c-future', 'reading');
      study.grade({ sessionId: f.sessionId, token: f.item.token, revision: f.item.revision, action: 'read' });
      const row = db.query('SELECT due_at FROM reading_state WHERE node_id=?').get('c-future');
      if (i < 5) now = row.due_at + 10000;
      study.stop('reading');
    }
    const snapBefore = () => ({
      priority: db.getNode('c-future').priority,
      ...db.query('SELECT due_at, interval_ms, reps, revision FROM reading_state WHERE node_id=?').get('c-future'),
      adjustment: db.getSetting('todoAdjustment:c-future'),
    });

    // 1) 在活跃会话聚焦 c-due 时测试：已到期卡改优先度（0/10/null）不触发未来重排，且当前卡不跳走
    let active = study.startDeck('f0402', 'reading');
    active = study.focus('c-due', 'reading');
    const dueRowBefore = db.query('SELECT due_at, interval_ms FROM reading_state WHERE node_id=?').get('c-due');
    for (const p of [0, 10, null]) {
      study.setPriority('c-due', p);
      assert.equal(study.snapshot('reading').item.id, 'c-due', 'V48 调整优先度后当前手中卡不得跳走');
      assert.deepEqual(db.query('SELECT due_at, interval_ms FROM reading_state WHERE node_id=?').get('c-due'), dueRowBefore);
      assert.equal(db.getSetting('todoAdjustment:c-due'), null);
    }

    // 2) 损坏历史（非法 JSON）卡片调整优先度：仅改优先度，不抛错也不写半份调整
    db.query('UPDATE reading_state SET reps=1, last_read_at=?, due_at=? WHERE node_id=?').run(now - 1000, now + 86400000, 'c-bad');
    db.query(
      "INSERT INTO reading_log(event_id,node_id,reviewed_at,action,before_state,after_state) VALUES('bad-evt','c-bad',?,'read','{}','{broken-json')",
    ).run(now - 1000);
    study.setPriority('c-bad', 9);
    assert.equal(db.getNode('c-bad').priority, 9);
    assert.equal(db.getSetting('todoAdjustment:c-bad'), null);

    // 3) 注入第二次写入（retimeTodo 更新 due_at）失败：整笔事务必须回滚，不得留下半份 todoAdjustment 或优先度
    const beforeFail = snapBefore();
    db.db.exec(
      "CREATE TEMP TRIGGER fail_retime BEFORE UPDATE OF due_at ON reading_state WHEN NEW.node_id='c-future' BEGIN SELECT RAISE(ABORT,'retime failed'); END",
    );
    assert.throws(() => study.setPriority('c-future', 10), /retime failed/);
    db.db.exec('DROP TRIGGER fail_retime');
    assert.deepEqual(snapBefore(), beforeFail, '第二次写失败不得留下半份 adjustment、优先度或排期');
    assert.equal(study.snapshot('reading').item.id, 'c-due');

    // 4) 解除故障后重试：恰好生效一次（再次设置同优先度幂等不重复写入），重开数据库完全一致
    study.setPriority('c-future', 10);
    const afterRetry = snapBefore();
    assert.equal(afterRetry.priority, 10);
    assert.ok(afterRetry.adjustment && afterRetry.due_at !== beforeFail.due_at);
    study.setPriority('c-future', 10);
    assert.deepEqual(snapBefore(), afterRetry, '重复设置同一优先度不得二次写入');
    db.close();

    db = open();
    assert.deepEqual(snapBefore(), afterRetry);
  } finally {
    try {
      db.close();
    } catch {}
  }
});
