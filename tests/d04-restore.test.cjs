/** 留存来源经界面撤销、跨库重放和证据异常后的恢复行为。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, cpSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const {
  Repository, StudyService, collectSyncIds, collectSyncOps, applySyncOps,
} = require('../dist/storage-test.cjs');

const target = {};
const { outputFiles } = require('esbuild').buildSync({
  entryPoints: [join(__dirname, '../src/ui/workspace/session-actions.ts')],
  bundle: true, platform: 'node', format: 'cjs', write: false,
});
require('node:vm').runInNewContext(outputFiles[0].text, { module: target, require });

test('留存证据逐项映射互斥队列，无效或未知状态均不得恢复', () => {
  const store = { exports: {} };
  const { outputFiles } = require('esbuild').buildSync({
    entryPoints: [join(__dirname, '../src/study/store/lifecycle-sql.ts')],
    bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external',
  });
  new Function('module', 'exports', 'require', outputFiles[0].text)(store, store.exports, require);
  const { currentHoldEntry, queryPreHoldRestoreState } = store.exports;
  const expected = [
    ['review', true, false], ['todo', false, true], ['stop', false, true],
    ['disabled', false, false], ['completed', false, false],
  ];
  for (const [status, reviewEnabled, pushEnabled] of expected) {
    const db = { reading: { holdEvidence: () => ({ status, event: 'origin' }) } };
    assert.deepEqual(currentHoldEntry(db, 'card'), { event_id: 'origin' });
    assert.deepEqual(queryPreHoldRestoreState(db, 'card'), { reviewEnabled, pushEnabled }, status);
  }
  for (const status of ['missing', 'invalid', 'conflict', 'unknown', 'constructor']) {
    const db = { reading: { holdEvidence: () => ({ status, event: 'ignored' }) } };
    assert.equal(currentHoldEntry(db, 'card'), undefined);
    assert.throws(() => queryPreHoldRestoreState(db, 'card'), /留存前的状态缺失或冲突/);
  }
  const legacy = { reading: { holdEvidence: () => ({ status: 'completed' }) } };
  assert.equal(currentHoldEntry(legacy, 'card'), undefined);
  assert.deepEqual(queryPreHoldRestoreState(legacy, 'card'), { reviewEnabled: false, pushEnabled: false });
});

async function holdWithUndo(study, id) {
  let task, undo;
  const noop = () => {};
  target.exports.toggleSessionCardHold({
    deps: {
      views: { current: () => ({ note: { id } }) },
      ui: { hideStudyMenu: noop, applyCardBadge: noop },
      services: {
        enqueue: fn => { task = fn(); }, recordUndo: change => { undo = change; },
        save: noop, message: noop, refreshCounts: noop,
      },
      state: { patchCardFlags: noop },
    },
    studyRequest(method, body) {
      assert.equal(body.id, id);
      if (method === 'nodeStudy') return study.nodeState(id);
      assert.equal(method, 'setCardHold');
      return study.setHold(id, body.hold);
    },
  });
  await task;
  assert.ok(undo);
  return async () => {
    let called = 0;
    await undo.run(() => called++);
    assert.equal(called, 1);
  };
}

async function fixture(t, source) {
  const dir = mkdtempSync(join(tmpdir(), 'hold-source-'));
  let a = new Repository(join(dir, 'a')), b;
  t.after(() => {
    a.close(); b?.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  let now = Date.now() + 1000;
  const clock = () => now;
  const parentId = a.create({kind:'folder', title:'来源对照'}).node.id;
  const study = await StudyService.create(a, clock);
  const kind = ['review','paused'].includes(source) ? 'cloze' : 'topic';
  const id = a.create({kind, title:source, parentId}).node.id;
  study.register(id);
  if (kind === 'cloze') study.setEnabled(id, true);
  if (source === 'paused') {
    now += 1000;
    study.setEnabled(id, false);
  }
  if (source === 'completed') {
    const {sessionId,item} = study.startDeck(parentId, 'reading');
    study.grade({sessionId,token:item.token,revision:item.revision,action:'dismiss'});
    study.stop('reading');
  }
  study.setPriority(id, 7);
  a.close();
  cpSync(join(dir,'a'), join(dir,'b'), {recursive:true});
  a = new Repository(join(dir,'a'));
  b = new Repository(join(dir,'b'));
  const sa = await StudyService.create(a, clock), sb = await StudyService.create(b,clock);
  const step = () => { now += 1000; };
  step();
  return {a,b,sa,sb,id,step};
}
test('旧停推只接受同一排程事件，暂停标志不能代替留存来源', async t => {
  const { a, sa, id } = await fixture(t, 'paused');
  sa.setPushEnabled(id, false);
  const evidence = a.reading.holdEvidence(id, false);
  assert.equal(evidence.status, 'stop');
  assert.ok(evidence.event);
  a.query("INSERT INTO node_tags(node_id,tag) VALUES(?,'hold')").run(id);
  const key = 'holdUpgradeItem:' + id;
  for (const value of [null, { status: 'stop' }, { ...evidence, event: 'other' }, { ...evidence, status: 'paused' }]) {
    a.setSetting(key, value);
    assert.deepEqual(a.reading.holdEvidence(id, true), { status: 'conflict', event: evidence.event });
    assert.throws(() => sa.setHold(id, false));
    assert.equal(sa.nodeState(id).hold, true);
  }
  a.setSetting(key, { ...evidence, held: false, paused: true });
  assert.deepEqual(a.reading.holdEvidence(id, true), evidence);
  sa.setHold(id, false);
  assert.equal(sa.nodeState(id).pushEnabled, true);
  assert.equal(sa.nodeState(id).reviewEnabled, false);
});

function snapshot(db,s,id) {
  const {hold,reviewEnabled,pushEnabled,dismissed,priority} = s.nodeState(id);
  const read = db.query('SELECT due_at,interval_ms,reps,last_read_at FROM reading_state WHERE node_id=?').get(id);
  const review = db.query('SELECT review_deck_id,due_at,stage,state FROM review_cards WHERE node_id=?').get(id);
  return {hold,reviewEnabled,pushEnabled,dismissed,priority,read,review};
}

for (const source of ['review','paused','todo','completed']) {
  test('留存来源、界面撤销与同一排程跨库重复回放 ' + source, async t => {
    const {a,b,sa,sb,id,step} = await fixture(t,source);
    const local = () => snapshot(a,sa,id), peer = () => snapshot(b,sb,id);
    const base = local();
    assert.deepEqual(peer(),base);
    assert.equal(base.reviewEnabled,source==='review');
    assert.equal(base.pushEnabled,source==='paused'||source==='todo');
    assert.equal(base.dismissed,source==='completed');
    const undo = await holdWithUndo(sa,id);
    const held = local();
    assert.ok(held.hold && !held.reviewEnabled && !held.pushEnabled);
    step();
    await undo();
    assert.deepEqual(local(),base);
    step();
    sa.setHold(id,true);
    const ops = collectSyncOps(a,collectSyncIds(a,true));
    assert.ok(ops.length);
    applySyncOps(b,ops);
    assert.deepEqual(peer(),held);
    applySyncOps(b,ops);
    assert.deepEqual(peer(),held);
    step();
    sb.setHold(id,false);
    assert.deepEqual(peer(),base);
    applySyncOps(b,ops);
    assert.deepEqual(peer(),base);
    step();
    sa.setHold(id,false);
    assert.deepEqual(local(),base);
  });
}

for (const problem of ['absent','undone','conflict','incomplete']) {
  test('来源不可靠时拒绝取消，保留留存和原始记录 ' + problem, async t => {
    const {a,sa,id,step} = await fixture(t,'review');
    sa.setHold(id,true);
    const {event_id,before_state} = a.query("SELECT event_id,before_state FROM study_operations WHERE node_id=? AND kind='schedule' ORDER BY rowid DESC LIMIT 1").get(id);
    if (problem === 'absent') a.query('DELETE FROM study_operations WHERE event_id=?').run(event_id);
    else if (problem === 'undone') a.query('UPDATE study_operations SET undone_at=reviewed_at+1 WHERE event_id=?').run(event_id);
    else {
      const prior = JSON.parse(before_state);
      if (problem === 'conflict') prior.reading.enabled = 1;
      else delete prior.reading;
      a.query('UPDATE study_operations SET before_state=? WHERE event_id=?').run(JSON.stringify(prior),event_id);
    }
    const inspect = () => ({
      state: snapshot(a,sa,id),
      events: a.query('SELECT * FROM study_operations WHERE node_id=? ORDER BY rowid').all(id),
    });
    const before = inspect();
    step();
    assert.throws(() => sa.setHold(id,false));
    assert.deepEqual(inspect(),before);
  });
}

test('同批取消遇到缺失来源时回滚已处理成员', async t => {
  const {a,sa,id,step} = await fixture(t,'todo');
  const second = a.create({kind:'topic',parentId:a.getNode(id).parentId,title:'第二张'}).node.id;
  sa.register(second);
  sa.setHoldBatch([id,second],true);
  a.query("DELETE FROM study_operations WHERE node_id=? AND kind='schedule'").run(second);
  const inspect = () => [id,second].map(key => ({
    state:snapshot(a,sa,key),
    events:a.query('SELECT * FROM study_operations WHERE node_id=? ORDER BY rowid').all(key),
  }));
  const before = inspect();
  step();
  assert.throws(() => sa.setHoldBatch([id,second],false));
  assert.deepEqual(inspect(),before);
});
