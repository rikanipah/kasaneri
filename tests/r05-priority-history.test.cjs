const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { Worker } = require('node:worker_threads');
const { openLibraryV48, StudyService, DatabaseClient } = require('../dist/storage-test.cjs');

test('优先度手动调回旧值仍记新操作，按事件撤销且不进入训练或同步记录', async () => {
  const root = mkdtempSync(join(tmpdir(), 'priority-history-'));
  let db, study, now = Date.now();
  async function open() {
    db?.close();
    db = (await openLibraryV48(join(root, 'db'), join(root, 'backup'), now)).repository;
    study = await StudyService.create(db, () => now);
  }
  try {
    await open();
    const parentId = db.create({ kind: 'folder', title: '目录' }).node.id;
    await study.hierarchyChanged();
    function card(title) {
      const id = db.create({ parentId, kind: 'topic', title, content: '正文' }).node.id;
      study.register(id);
      return id;
    }
    const a = card('甲'), b = card('乙');
    const events = () => db.query("SELECT * FROM study_operations WHERE session_id='card-history-v1' ORDER BY rowid").all();
    const snapshot = () => [events(), db.getNode(a).priority, db.getNode(b).priority,
      db.query('SELECT * FROM reading_state ORDER BY node_id').all()];
    const event = expected => ({ eventId: randomUUID(), expected });
    const undo = (id, change, expected) =>
      study.setPriority(id, change.expected, undefined, { eventId: change.eventId, expected, undo: true });
    const first = event(5), second = event(8), third = event(5);
    study.setPriority(a, 5);
    assert.deepEqual(events(), []);
    study.setPriority(a, 8, undefined, first);
    study.setPriority(a, 5, undefined, second);
    study.setPriority(a, 8, undefined, third);
    const rows = events();
    assert.deepEqual(rows.map(r => r.event_id), [first.eventId, second.eventId, third.eventId]);
    for (const row of rows) {
      assert.equal(row.node_id, a);
      assert.equal(row.kind, 'schedule');
      assert.equal(row.before_state, '{}');
      assert.equal(row.undone_at, null);
      assert.equal(row.reviewed_at, now);
    }
    assert.deepEqual(rows.map(r => JSON.parse(r.after_state)), [
      { operation: 'priority', before: 5, after: 8 },
      { operation: 'priority', before: 8, after: 5 },
      { operation: 'priority', before: 5, after: 8 },
    ]);
    study.setPriority(b, 8);
    const before = snapshot();
    assert.throws(() => undo(a, first, 8));
    assert.throws(() => undo(b, third, 8));
    assert.throws(() => undo(a, { ...third, expected: 7 }, 8));
    assert.throws(() => study.setPriority(a, 9, undefined, event(7)));
    assert.throws(() => study.setPriority(a, 9, undefined, { ...first, expected: 8 }));
    assert.deepEqual(snapshot(), before);
    await open();
    now += 100;
    undo(a, third, 8);
    assert.equal(db.getNode(a).priority, 5);
    assert.throws(() => undo(a, third, 8));
    assert.deepEqual(events().map(r => r.undone_at), [null, null, now, null]);
    undo(a, second, 5);
    undo(a, first, 8);
    assert.deepEqual(events().map(r => r.undone_at), [now, now, now, null]);
    assert.equal(db.getNode(a).priority, 5);
    assert.equal(db.getNode(b).priority, 8);
    for (const table of ['review_log', 'reading_log', 'memory_events'])
      assert.equal(db.query('SELECT count(*) n FROM ' + table).get().n, 0, table);
    assert.equal(db.query(`SELECT count(*) n FROM sync_op_stream s JOIN study_operations o ON s.event_id=o.event_id
      WHERE o.session_id='card-history-v1'`).get().n, 0);
  } finally {
    db?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Worker 优先度变更保留旧调用及会话返回值，拒绝伪造或重复撤销', async () => {
  const root = mkdtempSync(join(tmpdir(), 'priority-worker-'));
  const worker = new Worker(resolve(__dirname, '../dist/worker.cjs'), {
    workerData: { libraryDir: join(root, 'db'), trashDir: join(root, 'trash'), locale: 'zh-CN' },
  });
  const client = new DatabaseClient(worker, () => {});
  try {
    await client.ready;
    const request = (action, payload) => client.request(action, payload);
    const parentId = (await request('create', { kind: 'folder', title: '目录' })).node.id;
    const { id } = (await request('create', { kind: 'topic', parentId, title: '题', content: '正文' })).node;
    await request('setPriority', { id, priority: 7 });
    const { sessionId, item } = await request('reviewStart', { folderId: parentId, mode: 'reading' });
    assert.equal(item.id, id);
    const reading = { sessionId, token: item.token, revision: item.revision, position: 3 };
    const eventId = randomUUID();
    const snap = await request('setPriority', { id, priority: 8, reading, priorityEvent: { eventId, expected: 7 } });
    assert.equal(snap.sessionId, sessionId);
    const undo = { id, priority: 7, priorityEvent: { eventId, expected: 8, undo: true } };
    await assert.rejects(request('setPriority', { ...undo, priorityEvent: { eventId: '', expected: 8, undo: true } }));
    await assert.rejects(request('setPriority', { ...undo, priorityEvent: { eventId: randomUUID(), expected: 8, undo: true } }));
    assert.equal((await request('nodeStudy', { id })).priority, 8);
    await request('setPriority', undo);
    await assert.rejects(request('setPriority', undo));
    assert.equal((await request('nodeStudy', { id })).priority, 7);
  } finally {
    await client.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('临近到期换档舍入到今天，凭原事件撤销精确恢复，拒绝覆盖后续评价',async t=>{
  const root=mkdtempSync(join(tmpdir(),'priority-zero-'));
  let now=new Date(2026,0,12,12).getTime();
  const db=(await openLibraryV48(join(root,'db'),join(root,'backup'),now)).repository;
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true})});
  const study=await StudyService.create(db,()=>now);
  const parentId=db.create({kind:'folder',title:'优先度'}).node.id;
  await study.hierarchyChanged();
  const {id}=db.create({kind:'topic',parentId,title:'归零'}).node;
  study.register(id);
  study.setPriority(id,0);
  const read=()=>db.query('SELECT due_at,interval_ms FROM reading_state WHERE node_id=?').get(id);
  for(let i=0;i<10;i++){
    study.gradeTreeReading({id,action:'read'});
    now=read().due_at+3600000;
  }
  study.gradeTreeReading({id,action:'read'});
  const original=read();
  now=original.due_at-86400000;
  for(const stale of [false,true]){
    const eventId=randomUUID();
    study.setPriority(id,10,undefined,{eventId,expected:0});
    assert.ok(read().due_at<=now);
    const undo=()=>study.setPriority(id,0,undefined,{eventId,expected:10,undo:true});
    if(stale){
      study.gradeTreeReading({id,action:'later'});
      const current=read();
      assert.throws(undo,/无法撤销/);
      assert.deepEqual(read(),current);
    }else{
      undo();
      assert.deepEqual(read(),original);
      assert.equal(db.getSetting('todoAdjustment:'+id),null);
    }
  }
});
