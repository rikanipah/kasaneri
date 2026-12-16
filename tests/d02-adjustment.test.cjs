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
