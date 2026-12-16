/** 旧 210 的两份裁决先于再次加入 N 产生，网络传输时 N 可以提前到达。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const fs = require('node:fs');
const {
  Repository,
  openLibraryV48,
  StudyService,
  ContentJournal,
  applySyncOps,
  collectSyncIds,
  collectSyncOps,
  isObsoleteConflict,
  syncDecisionFor,
  resolveSyncConflict,
  storedScheduleConflicts,
  applySyncDecisions,
  collectSyncDecisions,
  replayPendingSyncOps,
} = require('../dist/storage-test.cjs');
async function pair(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'decision-enrollment-')),
    peers = [];
  t.after(() => {
    for (const p of peers) p.db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  let now = Date.now() - 30 * 86400000;
  const tick = () => (now += 1000);
  for (const name of ['a', 'b']) {
    const path = join(root, name);
    const db = (await openLibraryV48(path, join(root, 'backup'), now)).repository;
    const p = { db, path };
    peers.push(p);
    p.study = await StudyService.create(db, () => now);
  }
  const [a, b] = peers;
  const parentId = a.db.create({ kind: 'folder', title: '合成' }).node.id;
  await a.study.hierarchyChanged();
  const id = a.db.create({ kind: 'cloze', parentId, title: '新卡', content: '问', answer: '答' }).node.id;
  a.study.register(id);
  const journal = new ContentJournal(b.db);
  journal.receive(new ContentJournal(a.db).captureDirty());
  for (const { nodeId, result } of journal.applyPending()) {
    assert.equal(result.status, 'applied');
    b.study.register(nodeId);
  }
  await b.study.hierarchyChanged();
  const ops = p => collectSyncOps(p.db, collectSyncIds(p.db, true)).filter(o => o.nodeId === id);
  const restart = async () => {
    for (const p of peers) {
      p.db.close();
      p.db = new Repository(p.path);
      p.study = await StudyService.create(p.db, () => now);
    }
  };
  const state = p => ({
    review: p.db.query('SELECT enabled,due_at,state,stage FROM review_cards WHERE node_id=?').get(id),
    reading: p.db
      .query('SELECT enabled,due_at,interval_ms,reps,last_read_at FROM reading_state WHERE node_id=?')
      .get(id),
    origin: p.db.getSetting('todoOrigin:' + id),
    pending: p.db.getSetting('readingPendingGrade:' + id),
    priority: p.db.getNode(id).priority,
  });
  for (const enabled of [true, false, true]) {
    tick();
    a.study.setEnabled(id, enabled);
  }
  // 仅移除旧协议没有的暂停引用，源库与接收端都保留同一份原件。
  const [, pause, last] = ops(a);
  const details = JSON.parse(last.details);
  assert.equal(details.pauseId, pause.id);
  delete details.pauseId;
  a.db
    .query("UPDATE study_operations SET after_state=json_set(after_state,'$.details',?) WHERE event_id=?")
    .run(JSON.stringify(details), last.id);
  const events = ops(a);
  for (const i of [2, 1, 0]) applySyncOps(b.db, [events[i]]);
  const records = storedScheduleConflicts(b.db).filter(r => !r.archived);
  assert.equal(records.length, 2);
  const snapshots = ops(b).filter(o => o.action === 'snapshot');
  assert.equal(snapshots.length, 2);
  applySyncOps(a.db, snapshots);
  assert.equal(ops(a).length, 5);
  const choose = (i, choice) => {
    const row = records.find(r => r.detail.incoming.id === events[i].id);
    resolveSyncConflict(b.db, row.file, row.detail, choice);
  };
  return { a, b, id, ops, restart, state, choose, events };
}

for (const older of ['local', 'incoming']) {
  for (const order of ['N21', 'N12', '2N1', '21N']) {
    test('旧 210 暂停选 ' + older + ' 后再次加入 ' + order, async t => {
      const { a, b, id, ops, restart, state, choose, events } = await pair(t);
      choose(2, 'local');
      choose(1, older);
      assert.equal(state(b).review.enabled, 0);
      const choices = p => collectSyncDecisions(p.db).sort((x, y) => x.operationId.localeCompare(y.operationId));
      const decisions = choices(b);
      assert.equal(decisions.length, 2);
      const decision = i => decisions.find(d => d.pair.includes(events[i].id));
      await restart();
      b.study = await StudyService.create(b.db, Date.now);
      b.study.setEnabledBatch([id], true);
      const fresh = ops(b).find(op => op.reviewedAt > events[2].reviewedAt);
      assert.ok(fresh);
      assert.equal(state(b).review.enabled, 1);
      const pending = () => a.db.getSetting('syncPendingOp:' + fresh.id);
      const packets = order === 'N12' ? ['N', '12'] : [...order];
      for (const key of packets) {
        if (key !== 'N') {
          const batch = Array.from(key, digit => decision(Number(digit)));
          assert.deepEqual(applySyncDecisions(a.db, batch), { applied: key.length, errors: [] });
          continue;
        }
        const before = state(a);
        const result = applySyncOps(a.db, [fresh]);
        assert.equal(result.conflicts.length, 0);
        if (order === '21N') {
          assert.equal(result.applied, 1);
          assert.equal(result.deferred, 0);
        } else {
          assert.equal(result.deferred, 1);
          assert.equal(result.applied, 0);
          await restart();
          replayPendingSyncOps(a.db);
          assert.ok(pending());
          assert.deepEqual(state(a), before);
          assert.equal(ops(a).length, 5);
        }
      }
      // 收齐决定后仅重放待处理项，不重发 N，避免掩盖丢失的延期记录。
      replayPendingSyncOps(a.db);
      const verify = () => {
        assert.ok(!pending());
        assert.deepEqual(state(a), state(b));
        assert.deepEqual(ops(a), ops(b));
        assert.deepEqual(choices(a), decisions);
        assert.equal(storedScheduleConflicts(a.db).filter(r => !r.archived).length, 0);
      };
      verify();
      await restart();
      verify();
      assert.deepEqual(applySyncDecisions(a.db, decisions), { applied: 0, errors: [] });
      assert.equal(applySyncOps(a.db, [fresh]).applied, 0);
      assert.equal(replayPendingSyncOps(a.db).applied, 0);
      verify();
    });
  }
}

test('旧 210 再次加入前先收到首评分，重开后等待裁决并仅重放一次', async t => {
  const { a, b, id, ops, restart, state, choose, events } = await pair(t);
  choose(2, 'local');
  choose(1, 'local');
  await restart();
  let now = Date.now();
  b.study = await StudyService.create(b.db, () => now);
  b.study.setEnabledBatch([id], true);
  const fresh = ops(b).find(op => op.reviewedAt > events[2].reviewedAt);
  assert.ok(fresh);
  now += 1000;
  const { item, sessionId } = b.study.startDeck(b.db.getNode(id).parentId, 'cards');
  assert.equal(item.id, id);
  b.study.grade({ sessionId, token: item.token, revision: item.revision, rating: 4 });
  b.study.stop('cards');
  const grade = ops(b).find(op => op.kind === 'fsrs');
  assert.ok(grade);
  const before = state(a);
  const pending = op => a.db.getSetting('syncPendingOp:' + op.id);
  for (const op of [grade, fresh]) {
    const result = applySyncOps(a.db, [op]);
    assert.equal(result.deferred, 1);
    assert.equal(result.conflicts.length, 0);
    await restart();
    replayPendingSyncOps(a.db);
    assert.ok(pending(grade));
    if (op === fresh) assert.ok(pending(fresh));
    assert.deepEqual(state(a), before);
    assert.equal(ops(a).length, 5);
  }
  const decisions = collectSyncDecisions(b.db);
  assert.deepEqual(applySyncDecisions(a.db, decisions), { applied: 2, errors: [] });
  replayPendingSyncOps(a.db);
  const verify = () => {
    assert.ok(!pending(grade) && !pending(fresh));
    assert.deepEqual(state(a), state(b));
    assert.deepEqual(ops(a), ops(b));
    assert.equal(collectSyncDecisions(a.db).length, 2);
    assert.equal(storedScheduleConflicts(a.db).filter(r => !r.archived).length, 0);
  };
  verify();
  await restart();
  assert.equal(applySyncOps(a.db, [grade, fresh]).applied, 0);
  assert.equal(replayPendingSyncOps(a.db).applied, 0);
  verify();
});

test('旧 210 次评分、首评分、再次加入依次到达，重开后收齐裁决一次重放两次评分', async t => {
  const { a, b, id, ops, restart, state, choose, events } = await pair(t);
  choose(2, 'local');
  choose(1, 'local');
  await restart();
  let now = Date.now() - 10 * 86400000;
  b.study = await StudyService.create(b.db, () => now);
  b.study.setEnabledBatch([id], true);
  for (const rating of [1, 4]) {
    now = Math.max(now, state(b).review.due_at) + 1000;
    const { item, sessionId } = b.study.startDeck(b.db.getNode(id).parentId, 'cards');
    assert.equal(item.id, id);
    b.study.grade({ sessionId, token: item.token, revision: item.revision, rating });
    b.study.stop('cards');
  }
  const packets = ops(b).filter(op => op.reviewedAt > events[2].reviewedAt).reverse();
  assert.deepEqual(packets.map(op => op.kind), ['fsrs', 'fsrs', 'schedule']);
  const log = p => p.db
    .query('SELECT event_id, reviewed_at, rating, undone_at FROM review_log WHERE node_id=? ORDER BY reviewed_at')
    .all(id);
  const expected = log(b);
  assert.deepEqual(expected.map(row => row.rating), [1, 4]);
  const before = state(a);
  const pending = () => packets.filter(op => a.db.getSetting('syncPendingOp:' + op.id));
  for (const [i, op] of packets.entries()) {
    const result = applySyncOps(a.db, [op]);
    assert.equal(result.deferred, 1);
    assert.equal(result.conflicts.length, 0);
    await restart();
    replayPendingSyncOps(a.db);
    assert.deepEqual(pending(), packets.slice(0, i + 1));
    assert.deepEqual(log(a), []);
    assert.deepEqual(state(a), before);
  }
  assert.deepEqual(applySyncDecisions(a.db, collectSyncDecisions(b.db)), { applied: 2, errors: [] });
  replayPendingSyncOps(a.db);
  assert.deepEqual(pending(), []);
  assert.deepEqual(log(a), expected);
  assert.deepEqual(state(a), state(b));
  assert.deepEqual(ops(a), ops(b));
  await restart();
  assert.equal(replayPendingSyncOps(a.db).applied, 0);
  assert.deepEqual(log(a), expected);
});

// P 是依赖新加入 N 的暂停，D 是已选的两份裁决。N 最后单独到达时，不能等下一轮同步才执行 P。
for (const older of ['local', 'incoming']) {
  for (const order of ['PDN', 'DPN']) {
    test('旧 210 Worker 暂停选 ' + older + '，收齐 ' + order + ' 立即恢复暂停', async t => {
      const { Worker } = require('node:worker_threads');
      const { DatabaseClient } = require('../dist/storage-test.cjs');
      const { a, b, id, ops, restart, state, choose, events } = await pair(t);
      choose(2, 'local');
      choose(1, older);
      await restart();
      const choices = collectSyncDecisions(b.db);
      const decisions = [2, 1].map(i => choices.find(d => d.pair.includes(events[i].id)));
      let now = Date.now() - 1000;
      b.study = await StudyService.create(b.db, () => now);
      b.study.setEnabledBatch([id], true);
      const enrollment = ops(b).at(-1);
      now += 500;
      b.study.setEnabled(id, false);
      const pause = ops(b).at(-1);
      assert.equal(JSON.parse(pause.details).decisionEnrollmentId, enrollment.id);
      const errors = [];
      a.db.close();
      const worker = new Worker(require.resolve('../dist/worker.cjs'), {
        workerData: {
          libraryDir: a.path,
          trashDir: join(a.path, 'trash'),
          expectedSchema: 48,
          locale: 'zh-CN',
          contentSync: true,
        },
      });
      const client = new DatabaseClient(worker, error => errors.push(String(error)));
      try {
        await client.ready;
        for (const part of order) {
          if (part === 'D') {
            assert.deepEqual(await client.request('syncApplyDecisions', { decisions }), { applied: 2, errors: [] });
          } else {
            const result = await client.request('syncApplyOps', { ops: [part === 'P' ? pause : enrollment] });
            assert.equal(result.conflicts.length, 0);
            if (part === 'P') assert.equal(result.deferred, 1);
          }
        }
        const ids = [enrollment.id, pause.id];
        const received = await client.request('syncOps', { ids });
        assert.deepEqual(
          ids.map(key => received.find(row => row.id === key)),
          [enrollment, pause],
        );
      } finally {
        await client.close();
        a.db = new Repository(a.path);
      }
      assert.deepEqual(errors, []);
      for (const op of [enrollment, pause]) assert.ok(!a.db.getSetting('syncPendingOp:' + op.id));
      assert.equal(state(a).review.enabled, 0);
      assert.deepEqual(state(a), state(b));
      assert.deepEqual(ops(a), ops(b));
      assert.equal(storedScheduleConflicts(a.db).filter(r => !r.archived).length, 0);
    });
  }
}

for (const second of [false, true]) {
  test('旧 210 撤销第 ' + (second ? 2 : 1) + ' 次评分后重评先到', async t => {
    const { a, b, id, ops, restart, state, choose, events } = await pair(t);
    choose(2, 'local');
    choose(1, 'local');
    await restart();
    let now = Date.now() - 10 * 86400000;
    b.study = await StudyService.create(b.db, () => now);
    b.study.setEnabledBatch([id], true);
    for (const rating of second ? [1, 4] : [4]) {
      now = Math.max(now, state(b).review.due_at) + 1000;
      const { item, sessionId } = b.study.startDeck(b.db.getNode(id).parentId, 'cards');
      b.study.grade({ sessionId, token: item.token, revision: item.revision, rating });
      if (rating === 4) {
        now += 1000;
        const restored = b.study.undo(item.token, sessionId);
        now += 1000;
        b.study.grade({ sessionId, token: restored.item.token, revision: restored.item.revision, rating: 3 });
      }
      b.study.stop('cards');
    }
    const batch = ops(b).filter(o => o.reviewedAt > events[2].reviewedAt);
    const [target, undo, retry] = batch.slice(-3);
    const enrollment = batch[0];
    const details = JSON.parse(retry.details);
    assert.deepEqual(JSON.parse(undo.details).target, { kind: 'fsrs', id: target.id, at: target.undoneAt });
    assert.equal(JSON.parse(undo.beforeState).review.state, target.afterState);
    assert.equal(JSON.parse(undo.afterState).review.state, target.beforeState);
    assert.equal(retry.beforeState, target.beforeState);
    assert.equal(details.clearObservation.previous, second ? batch[1].id : null);
    assert.equal(details.decisionEnrollmentId, enrollment.id);
    const before = state(a);
    assert.equal(applySyncOps(a.db, [retry]).deferred, 1);
    await restart();
    replayPendingSyncOps(a.db);
    assert.ok(a.db.getSetting('syncPendingOp:' + retry.id));
    assert.deepEqual(state(a), before);
    applySyncOps(a.db, batch.slice(0, -1));
    assert.deepEqual(applySyncDecisions(a.db, collectSyncDecisions(b.db)), { applied: 2, errors: [] });
    replayPendingSyncOps(a.db);
    assert.deepEqual(state(a), state(b));
    assert.deepEqual(ops(a), ops(b));
    for (const op of batch) assert.ok(!a.db.getSetting('syncPendingOp:' + op.id));
  });
}

test('旧 210 手选再加入后仅隐藏有完整证据的旧暂停，保留原件且不产生第二份决定', async t => {
  const { b, ops, restart, state, choose, events } = await pair(t);
  const record = storedScheduleConflicts(b.db).find(r => r.detail.incoming.id === events[1].id);
  const obsolete = () => isObsoleteConflict(b.db, record.detail);
  assert.equal(obsolete(), false);
  choose(2, 'incoming');
  const saved = state(b);
  const originals = ops(b);
  const decisions = collectSyncDecisions(b.db);
  assert.equal(decisions.length, 1);
  assert.equal(obsolete(), true);
  await restart();
  assert.equal(obsolete(), true);
  assert.equal(syncDecisionFor(b.db, record.detail), null);
  assert.throws(() => choose(1, 'incoming'), /旧冲突不能覆盖/);
  assert.deepEqual(state(b), saved);
  assert.deepEqual(ops(b), originals);
  assert.deepEqual(collectSyncDecisions(b.db), decisions);
  b.db.query('DELETE FROM study_operations WHERE event_id=?').run(events[0].id);
  assert.equal(obsolete(), false);
});
