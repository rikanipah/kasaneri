/** 待办轻松日只影响下一次落日，底层精确间隔、逾期和旧排程不随偏好重写。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, cpSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { openLibraryV48, StudyService, ContentJournal, Repository } = require('../dist/storage-test.cjs');

const at = n => Date.UTC(2026, 11, 14 + n, 4); // 周一
const prefer = day => Array.from({ length: 7 }, (_, i) => i === day % 7 ? 1 : 0.0001);
const DAY = 86400000;

test('普通复习和批量重排按最近祖先的轻松日选日，撤销覆盖则恢复全局', async t => {
  const { db, s } = await fixture(t);
  const parent = db.zones.createContainer('review', 'parent');
  const child = db.zones.createContainer('review', 'child', parent);
  await s.hierarchyChanged();
  const check = expected => {
    for (const batch of [undefined, { pending: new Set(), loads: new Map(), size: 10 }]) {
      const result = s.scheduling.resolveReviewInterval('fixed', child, {
        algorithmIntervalDays: 10, minimumDays: 1, maximumDays: 100, baseNow: at(0),
        currentNow: at(0), reps: 3, batch,
      });
      assert.equal(result.algorithmDueAt, at(10));
      assert.equal(result.actualDueAt, at(expected));
    }
  };
  check(12);
  await s.saveDeckConfig({ folderId: parent, overrides: { easyDays: prefer(8) } });
  check(8);
  await s.saveDeckConfig({ folderId: child, overrides: { easyDays: prefer(9) } });
  check(9);
  await s.saveDeckConfig({ folderId: child, overrides: null });
  check(8);
  await s.saveDeckConfig({ folderId: parent, overrides: null });
  check(12);
});

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'todo-adjust-'));
  const source = join(root, 'source');
  let now = at(0) + 10000, db, study;
  t.after(() => { db?.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  async function open() {
    db = (await openLibraryV48(source, join(root, 'backup'), now)).repository;
    study = await StudyService.create(db, () => now);
  }
  await open();
  const parentId = db.create({ kind: 'folder', title: '待办' }).node.id;
  await study.hierarchyChanged();
  const settings = async changes => {
    const cfg = study.config();
    await study.saveConfig({ settings: { ...cfg.settings, ...changes }, shortcuts: cfg.shortcuts });
  };
  await settings({
    readingFuzz: true, readingInitialDays: 10, readingLaterDays: 10, dayStartHour: 4,
    shareEasyDays: true, easyDays: prefer(12), readingEasyDays: prefer(8),
  });
  return {
    get db() { return db; }, get s() { return study; }, settings, day(n) { now = at(n); },
    async fork() {
      db.close();
      db = null;
      const peer = join(root, 'peer');
      cpSync(source, peer, { recursive: true });
      await open();
      return new Repository(peer);
    },
    add(title) {
      const id = db.create({ kind: 'topic', title, parentId }).node.id;
      study.register(id);
      return id;
    },
    row(id) {
      return db.query('SELECT due_at,interval_ms,reps FROM reading_state WHERE node_id=?').get(id);
    },
  };
}

for (const action of ['read', 'later']) {
  test(action + ' 共用与独立轻松日只调整实际到期，推送按实际入队、算法逾期排序', async t => {
    const f = await fixture(t);
    const id = f.add('原卡');
    function grade(days) {
      const { sessionId, item } = f.s.start(null, 'reading');
      assert.equal(item.pushPreview[action], at(days));
      f.s.grade({ sessionId, revision: item.revision, token: item.token, action });
      assert.equal(f.row(id).due_at, at(days));
      const log = f.db.query('SELECT after_state FROM reading_log WHERE node_id=? AND undone_at IS NULL').get(id);
      return JSON.parse(log.after_state).todo;
    }
    const original = grade(12);
    assert.equal(original.result.due, at(10));
    f.s.undo();
    await f.settings({ shareEasyDays: false });
    assert.deepEqual(grade(8), original);
    f.s.undo();
    await f.settings({ readingFuzz: false });
    assert.deepEqual(grade(8), original);
    f.s.undo();
    await f.settings({ readingEasyDays: Array(7).fill(1) });
    assert.deepEqual(grade(10), original);
    f.s.undo();
    await f.settings({ readingFuzz: true, shareEasyDays: true, readingEasyDays: prefer(8) });
    assert.deepEqual(grade(12), original);
    f.day(11);
    await f.settings({ newCardSortBaseDays: 10, readingFuzz: false });
    const other = f.add('新卡');
    assert.equal(f.s.start(null, 'reading').item?.id, other);
    f.day(12);
    assert.equal(f.s.start(null, 'reading').item?.id, id);
    assert.equal(f.row(id).interval_ms, 10 * DAY);
  });
}

test('短间隔只取整，等容量候选日均摊负载，精确小数留给下一次评价', async t => {
  const f = await fixture(t);
  await f.settings({ readingInitialDays: 2.4, easyDays: Array(7).fill(1) });
  const short = f.add('短间隔');
  f.s.gradeTreeReading({ id: short, action: 'read' });
  assert.equal(f.row(short).due_at, at(2));
  assert.equal(f.row(short).interval_ms, 2.4 * DAY);
  const counts = Array(5).fill(0);
  for (let n = 0; n < 20; n++) {
    const id = f.add('均摊' + n);
    f.s.gradeTreeReading({ id, action: 'later' });
    const index = Array.from({ length: 5 }, (_, i) => at(i + 8)).indexOf(f.row(id).due_at);
    assert.notEqual(index, -1);
    counts[index]++;
  }
  assert.deepEqual(counts, [4, 4, 4, 4, 4]);
  await f.settings({ readingFuzz: false });
  f.day(2);
  f.s.gradeTreeReading({ id: short, action: 'read' });
  assert.equal(f.row(short).interval_ms, Math.round(2.4 * 1.8825 * DAY));
});

test('轻松日延长的实际排程仍可同步同一评价上的优先度换档', async t => {
  const f = await fixture(t);
  const id = f.add('换档');
  f.s.gradeTreeReading({ id, action: 'read' });
  assert.equal(f.row(id).due_at, at(12));
  new ContentJournal(f.db).captureDirty();
  const peer = await f.fork();
  try {
    f.day(2);
    f.s.setPriority(id, 10);
    const changes = new ContentJournal(f.db).captureDirty();
    const change = changes.find(x => x.nodeId === id);
    assert.ok(change.value.todoAdjustment);
    const journal = new ContentJournal(peer);
    journal.receive(changes);
    journal.applyPending();
    assert.deepEqual(peer.getSetting('todoAdjustment:' + id), f.db.getSetting('todoAdjustment:' + id));
    assert.equal(peer.query('SELECT due_at FROM reading_state WHERE node_id=?').get(id).due_at, f.row(id).due_at);
  } finally { peer.close(); }
});

test('待办选卡在单次扫描内复用配额，跨日、切换可用组和置尾时重新核对', () => {
  const {rankedTodo}=require('../dist/storage-test.cjs');
  const now=Date.UTC(2026, 11, 14, 6);
  const rows=['a','b','c'].map((id,i)=>({
    id, folder_id:i===2?'other':'main', kind:'material', created:'2026-01-01',
    due_at:now-1,algorithm_due:i===0?now:now-1, interval_ms:DAY, action:'read',
  }));
  const blocked=new Set(),visited=[];
  const port={now,settings:{dayStartHour:6},repository:{reading:{iterateQueueByPriority:()=>rows}},
    hasDailyQuota(id){visited.push(id);return !blocked.has(id)}};
  assert.deepEqual(rankedTodo(port,null),['b','c','a']);
  assert.deepEqual(visited,['main','other']);
  assert.deepEqual(rankedTodo(port,null,new Set(['b'])),['c']);
  blocked.add('other');
  assert.deepEqual(rankedTodo(port,null,new Set(['b'])),['a']);
  blocked.clear();
  port.now=now-1;
  assert.deepEqual(rankedTodo(port,null),['a','b','c']);
  assert.deepEqual(rankedTodo(port,null,new Set(['c','b','a'])),['c']);
});
