const { test } = require('node:test'),
  assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { join } = require('node:path'),
  { tmpdir } = require('node:os');
const {
  Repository,
  openLibraryV48,
  CardRelations,
  CardDependencies,
  collectSyncOps,
  collectSyncIds,
  applySyncOps,
  maxSyncOpSeq,
  syncOpIndexId,
  writeSyncOpCursor,
  collectMemoryGarbage,
} = require('../dist/storage-test.cjs');
const { check } = require('../scripts/check-sync-history.cjs');

const snapshot = db =>
  Object.fromEntries(
    [
      'sync_op_peer_cursor',
      'sync_op_stream',
      'memory_events',
      'retired_memory_events',
      'card_relations',
      'card_dependency_overrides',
      'sync_discarded_events',
      'reading_log',
      'review_log',
      'study_operations',
    ].map(table => [
      table,
      db.query('SELECT * FROM ' + table + (table === 'retired_memory_events' ? ' ORDER BY 1' : ' ORDER BY 1,2')).all(),
    ]),
  );
const cursor = db => db.query('SELECT * FROM sync_op_peer_cursor ORDER BY device_id,index_id').all();
const pair = (x, y) => [x, y].sort();
const has = (db, x, y) =>
  Boolean(
    db.query("SELECT 1 FROM card_relations WHERE parent_id=? AND child_id=? AND kind='related'").get(...pair(x, y)),
  );
const mode = (db, x, y) =>
  db.query('SELECT mode FROM card_dependency_overrides WHERE dependent_id=? AND prerequisite_id=?').get(x, y)?.mode;
function remove(db, x, y) {
  const [parentId, childId] = pair(x, y);
  assert.equal(new CardRelations(db).remove(x, { parentId, childId, kind: 'related' }), true);
}
test('两个测试库定向补回原事件，事务失败回滚，覆盖删除与重发保护', async t => {
  const root = mkdtempSync(join(tmpdir(), 'qa44-history-')),
    left = join(root, 'a'),
    right = join(root, 'b');
  const clock = Date.now;
  let now = clock() - 60000;
  Date.now = () => now;
  t.after(() => {
    Date.now = clock;
  });
  let a, b;
  t.after(() => {
    a?.close();
    b?.close();
    rmSync(root, { recursive: true, force: true });
  });
  a = (await openLibraryV48(left, join(root, 'bak-a'), Date.now())).repository;
  b = (await openLibraryV48(right, join(root, 'bak-b'), Date.now())).repository;
  const idx = syncOpIndexId(a);
  const folder = a.create({ kind: 'folder', title: '合成' }).node;
  b.writeSyncedNode(folder, null);
  const [x, y, known, change, race, expiry, post, del, late] = Array.from({ length: 9 }, (_, i) => {
    const node = a.create({ kind: 'cloze', title: '卡' + i, parentId: folder.id, content: '题', answer: '答' }).node;
    b.writeSyncedNode(node, null);
    return node.id;
  });
  const ids = () => collectSyncIds(a, true);
  const emit = callback => {
    const seen = new Set(ids());
    callback();
    const fresh = collectSyncOps(
      a,
      ids().filter(id => !seen.has(id)),
    );
    assert.equal(fresh.length, 1);
    return fresh[0];
  };
  const add = id => emit(() => new CardRelations(a).addRelated(x, id, 'child'));
  const requireFirst = id => emit(() => new CardDependencies(a).setOverride(x, id, 'require', null));
  const lostEdge = add(y),
    lostDep = requireFirst(y);
  const active = add(known);
  assert.equal(applySyncOps(b, [active]).applied, 1);
  add(change);
  requireFirst(change);
  const overwrite = db => {
    new CardRelations(db).addRelated(x, change, 'child');
    remove(db, x, change);
    const d = new CardDependencies(db);
    d.setOverride(x, change, 'require', null);
    d.setOverride(x, change, 'ignore', 'require');
  };
  now += 1000;
  overwrite(b);
  const racingEdge = add(race),
    racingDep = requireFirst(race);
  const expired = requireFirst(expiry);
  const seed = add(del);
  assert.equal(applySyncOps(b, [seed]).applied, 1);
  const lostOff = emit(() => remove(a, x, del));
  assert.equal(applySyncOps(b, [add(late)]).applied, 1);
  const end = maxSyncOpSeq(a);
  // 旧版消费一页后水位正常前进，但漏写几条关系。后续不再写游标。
  writeSyncOpCursor(b, 'sender', idx, end);
  const cursors = cursor(b);
  assert.equal(cursors[0].seq, end);
  const outside = add(post);
  const detect = () => {
    a.close();
    a = null;
    b.close();
    b = null;
    const report = check(left, right, 'sender', 100);
    a = new Repository(left);
    b = new Repository(right);
    assert.equal(report.status, 'ok');
    assert.equal(report.truncated, false);
    assert.equal(report.cursor, end);
    assert.deepEqual(cursor(b), cursors);
    return report;
  };
  const first = detect();
  assert.deepEqual(
    first.sample.map(r => r.id),
    [lostEdge, lostDep, racingEdge, racingDep, expired, lostOff].map(op => op.id),
  );
  assert.equal(first.stats.superseded, 2);
  const recover = report => {
    // 只使用本次检测编号和原始导出，不添加新编号或合成替代事件。
    const requested = report.sample.map(item => item.id);
    assert.equal(report.status, 'ok');
    assert.equal(report.truncated, false);
    const ops = collectSyncOps(a, requested);
    if (ops.length !== requested.length) throw Error('缺少原件');
    for (const [i, op] of ops.entries()) {
      const row = report.sample[i],
        edge = JSON.parse(op.afterState);
      assert.equal(op.id, row.id);
      assert.equal(op.kind, 'memory');
      assert.ok(['relation', 'prerequisite'].includes(edge.scope));
      assert.equal(edge.scope, row.scope);
      assert.equal(edge.state, row.state);
      const source = a.query("SELECT seq FROM sync_op_stream WHERE kind='memory' AND event_id=?").get(op.id);
      assert.equal(source.seq, row.seq);
      assert.ok(source.seq <= end);
    }
    return b.transaction(() => {
      assert.deepEqual(cursor(b), cursors);
      const result = applySyncOps(b, ops);
      assert.equal(result.deferred, 0);
      assert.deepEqual(result.conflicts, []);
      assert.deepEqual(collectSyncOps(b, requested), ops);
      assert.deepEqual(cursor(b), cursors);
      return result;
    });
  };
  // 识别完成后源端更新先修并回收旧事件。旧报告不能补一半。
  emit(() => new CardDependencies(a).setOverride(x, expiry, 'ignore', 'require'));
  assert.ok(collectMemoryGarbage(a, Date.now() + 60000, 0) >= 1);
  assert.deepEqual(collectSyncOps(a, [expired.id]), []);
  const beforeMissing = snapshot(b);
  assert.throws(() => recover(first), /缺少原件/);
  assert.deepEqual(snapshot(b), beforeMissing);
  const ready = detect();
  assert.ok(ready.stats['no-original'] >= 1);
  assert.deepEqual(
    ready.sample.map(r => r.id),
    [lostEdge, lostDep, racingEdge, racingDep, lostOff].map(op => op.id),
  );
  const source = snapshot(a);
  // 识别之后接收端又有本地删除和忽略，原回放只能记已收，不覆盖。
  now += 1000;
  new CardRelations(b).addRelated(x, race, 'child');
  remove(b, x, race);
  const local = new CardDependencies(b);
  local.setOverride(x, race, 'require', null);
  local.setOverride(x, race, 'ignore', 'require');
  const before = snapshot(b);
  assert.equal(has(b, x, y), false);
  assert.equal(mode(b, x, y), undefined);
  assert.equal(has(b, x, del), true);
  b.db.exec(`CREATE TEMP TRIGGER fail_second BEFORE INSERT ON memory_events
    WHEN NEW.scope='prerequisite' AND EXISTS(SELECT 1 FROM memory_events WHERE event_id='${lostEdge.id}')
    BEGIN SELECT RAISE(ABORT,'second write blocked'); END`);
  assert.throws(() => recover(ready), /second write blocked/);
  b.db.exec('DROP TRIGGER temp.fail_second');
  assert.deepEqual(snapshot(b), before);
  const result = recover(ready);
  assert.equal(result.applied, 3);
  assert.equal(result.skipped, 2);
  const restored = snapshot(b);
  const repeated = recover(ready).applied;
  assert.equal(repeated, 0);
  assert.deepEqual(snapshot(b), restored);
  assert.deepEqual(snapshot(a), source);
  const remaining = detect().sample.length;
  assert.equal(remaining, 0);
  assert.deepEqual(cursor(b), cursors);
  assert.ok(has(b, x, y) && has(b, x, known) && has(b, x, late));
  assert.equal(mode(b, x, y), 'require');
  assert.equal(has(b, x, del), false);
  for (const id of [change, race]) {
    assert.equal(has(b, x, id), false);
    assert.equal(mode(b, x, id), 'ignore');
  }
  assert.equal(mode(b, x, expiry), undefined);
  assert.deepEqual(collectSyncOps(b, [outside.id]), []);
  assert.deepEqual(snapshot(b), restored);
});
