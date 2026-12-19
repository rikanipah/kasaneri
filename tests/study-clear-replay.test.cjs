const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, cpSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Repository, StudyService, collectSyncOps, applySyncOps } = require('../dist/storage-test.cjs');

test('清除后时钟回拨，已见的排程事件重传不改状态，同刻异端新操作仍可应用', async () => {
  const root = mkdtempSync(join(tmpdir(), 'study-replay-'));
  const home = join(root, 'home');
  const peer = join(root, 'peer');
  let a, b;
  try {
    let now = Date.now() + 30000;
    a = new Repository(home);
    const setup = await StudyService.create(a, () => now);
    const parentId = a.create({ kind: 'folder', title: '分组' }).node.id;
    await setup.hierarchyChanged();
    const id = a.create({ parentId, kind: 'cloze', title: '卡' }).node.id;
    a.save({ id, revision: 0, content: '问', answer: '答' });
    setup.register(id);
    setup.setEnabled(id, true);
    a.close();
    a = null;
    cpSync(home, peer, { recursive: true });
    a = new Repository(home);
    b = new Repository(peer);
    const local = await StudyService.create(a, () => now);
    const remote = await StudyService.create(b, () => now);
    const old = local.setEnabled(id, false);
    const [replay] = collectSyncOps(a, [old.eventId]);
    local.restoreEnabledBatch([old]);
    now -= 1000;
    local.clearMemoryHistory(id);
    local.clearMemoryHistory(id);
    a.close();
    a = new Repository(home);
    now += 1000;
    const fresh = remote.setEnabled(id, false);
    const [incoming] = collectSyncOps(b, [fresh.eventId]);
    assert.notEqual(incoming.id, replay.id);
    assert.deepEqual({ ...incoming, id: replay.id }, replay);
    const enabled = () => a.query('SELECT enabled FROM review_cards WHERE node_id=?').get(id).enabled;
    const count = () => a.query('SELECT count(*) n FROM study_operations WHERE node_id=?').get(id).n;
    assert.equal(enabled(), 1);
    assert.equal(count(), 1);
    assert.equal(applySyncOps(a, [replay]).skipped, 1);
    assert.equal(enabled(), 1);
    assert.equal(count(), 1);
    assert.equal(applySyncOps(a, [incoming]).applied, 1);
    assert.equal(enabled(), 0);
    assert.equal(count(), 2);
    assert.equal(applySyncOps(a, [incoming, replay]).skipped, 2);
    assert.equal(count(), 2);
  } finally {
    a?.close();
    b?.close();
    rmSync(root, { recursive: true });
  }
});

for (const mode of ['cards', 'reading']) {
  test(mode + ' 清除后拒绝旧记录重传，保留新记录撤销标记和冲突裁决', async () => {
    const root = mkdtempSync(join(tmpdir(), 'grade-replay-'));
    let db = new Repository(root);
    let now = Date.now() + 30000;
    try {
      let service = await StudyService.create(db, () => now);
      const parentId = db.create({ kind: 'folder', title: '分组' }).node.id;
      await service.hierarchyChanged();
      const id = db.create({ parentId, kind: 'cloze', title: '卡' }).node.id;
      db.save({ id, revision: 0, content: '问', answer: '答' });
      service.register(id);
      service.setEnabled(id, true);
      if (mode === 'reading') service.setEnabled(id, false);
      const grade = () => {
        const { sessionId, item } = service.start(null, mode);
        service.grade({ sessionId, token: item.token, revision: item.revision,
          ...(mode === 'reading' ? { action: 'later' } : { rating: 3 }) });
        service.stop();
        return collectSyncOps(db, [item.token])[0];
      };
      const replay = grade();
      now -= 1000;
      service.clearMemoryHistory(id);
      db.close();
      db = new Repository(root);
      service = await StudyService.create(db, () => now);
      assert.equal(applySyncOps(db, [replay]).skipped, 1);
      assert.equal(collectSyncOps(db, [replay.id]).length, 0);
      now += 1000;
      const live = grade();
      const alternate = { ...live, id: require('node:crypto').randomUUID(), beforeState: '{}' };
      const { conflicts } = applySyncOps(db, [alternate]);
      assert.equal(conflicts.length, 1);
      const { applySyncDecisions } = require('../dist/storage-test.cjs');
      const decision = { pair: [live.id, alternate.id], operationId: live.id, at: now };
      assert.deepEqual(applySyncDecisions(db, [decision]), { applied: 1, errors: [] });
      assert.deepEqual(applySyncDecisions(db, [decision]), { applied: 0, errors: [] });
      assert.equal(applySyncOps(db, [{ ...live, undoneAt: now + 1 }]).applied, 1);
      assert.equal(collectSyncOps(db, [live.id])[0].undoneAt, now + 1);
      assert.equal(applySyncOps(db, [{ ...replay, undoneAt: now + 1 }]).skipped, 1);
      assert.equal(collectSyncOps(db, [replay.id]).length, 0);
    } finally {
      db.close();
      rmSync(root, { recursive: true });
    }
  });
}

for (const mode of ['cards', 'reading', 'schedule']) {
  test(mode + ' 旧库清除无水位，已见编号不回写，同刻的异机新编号正常处理', async t => {
    const root = mkdtempSync(join(tmpdir(), 'legacy-replay-'));
    const home = join(root, 'home'), peer = join(root, 'peer');
    let a = new Repository(home), b;
    t.after(() => {
      if (a.db.isOpen) a.close();
      b?.close();
      rmSync(root, { recursive: true, force: true });
    });
    const now = Date.now();
    const setup = await StudyService.create(a, () => now);
    const parentId = a.create({ kind: 'folder', title: 'group' }).node.id;
    await setup.hierarchyChanged();
    const id = a.create({ parentId, kind: 'cloze', title: 'card', content: 'q', answer: 'a' }).node.id;
    setup.register(id);
    setup.setEnabled(id, true);
    if (mode === 'reading') setup.setEnabled(id, false);
    a.close();
    cpSync(home, peer, { recursive: true });
    a = new Repository(home);
    b = new Repository(peer);
    const remote = await StudyService.create(b, () => now);
    const submit = () => {
      if (mode === 'schedule') return remote.setEnabled(id, false).eventId;
      const { sessionId, item } = remote.start(null, mode);
      remote.grade({ sessionId, token: item.token, revision: item.revision,
        ...(mode === 'reading' ? { action: 'later' } : { rating: 3 }) });
      remote.stop();
      return item.token;
    };
    const [fresh] = collectSyncOps(b, [submit()]);
    const old = { ...fresh, id: (mode === 'schedule' ? 'schedule:' : '') + require('node:crypto').randomUUID() };
    const stream = { cards: 'review', reading: 'reading', schedule: 'study' }[mode];
    // 旧清除保留流水编号，操作与评价行均已移除。
    a.query('INSERT INTO sync_op_stream(kind,event_id) VALUES(?,?)').run(stream, old.id);
    a.setSetting('syncPendingOp:' + old.id, old);
    a.close();
    a = new Repository(home);
    assert.equal(applySyncOps(a, [old, old]).skipped, 2);
    assert.equal(a.getSetting('syncPendingOp:' + old.id), null);
    assert.deepEqual(collectSyncOps(a, [old.id]), []);
    assert.equal(applySyncOps(a, [fresh]).applied, 1);
    assert.equal(collectSyncOps(a, [fresh.id]).length, 1);
    assert.equal(applySyncOps(a, [old]).skipped, 1);
    if (mode !== 'schedule') {
      assert.equal(applySyncOps(a, [{ ...fresh, undoneAt: now + 1 }]).applied, 1);
      assert.equal(collectSyncOps(a, [fresh.id])[0].undoneAt, now + 1);
    }
    assert.equal(a.query("SELECT count(*) n FROM study_operations WHERE session_id='study-clear-v1'").get().n, 0);
  });
}