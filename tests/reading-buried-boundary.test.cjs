const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Repository, StudyService } = require('../dist/storage-test.cjs');

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'reading-boundary-'));
  const db = new Repository(join(root, 'library'), join(root, 'trash'));
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  let now = new Date(2026, 5, 10, 12).getTime();
  const parent = db.create({ kind: 'folder', title: '父目录' }).node.id;
  const child = db.create({ kind: 'folder', parentId: parent, title: '子目录' }).node.id;
  const other = db.create({ kind: 'folder', title: '旁支' }).node.id;
  const study = await StudyService.create(db, () => now);
  function add(folder, title, due, buried = 0, enabled = 1) {
    const node = db.create({ parentId: folder, kind: 'topic', title, content: '正文' }).node;
    study.register(node.id);
    db.query('UPDATE reading_state SET due_at=?,buried_until=?,enabled=? WHERE node_id=?')
      .run(due, buried, enabled, node.id);
    study.invalidate();
    return node.id;
  }
  return {
    db, study, now, parent, child, other, add,
    at(time) {
      now = time;
      study.invalidate();
    },
  };
}

test('待办唤醒在全库与父子目录中分别取最早有效时刻，计入空白卡且忽略暂停', async t => {
  const { db, study, now, parent, child, other, add, at } = await fixture(t);
  assert.equal(study.startDeck(parent, 'reading').nextDueAt, null);
  const release = now + 60_000;
  const id = add(child, '先到期后解禁', now - 1, release);
  add(parent, '先解禁后到期', release + 500, now + 1);
  add(child, '同一时刻', release + 100, release + 100);
  add(other, '其他目录', now + 20);
  add(child, '已暂停', now + 10, now + 15, 0);
  const blank = db.create({ parentId: child, kind: 'topic', title: '空白' }).node;
  study.register(blank.id);
  db.query('UPDATE reading_state SET due_at=?,buried_until=?,enabled=1 WHERE node_id=?')
    .run(now + 2, now + 3, blank.id);
  assert.equal(db.query('SELECT eligible FROM reading_state WHERE node_id=?').get(blank.id).eligible, 1);
  study.invalidate();
  assert.equal(study.start(null, 'reading').nextDueAt, now + 3);
  assert.equal(study.startDeck(child, 'reading').nextDueAt, now + 3);
  study.setPushEnabled(blank.id, false);
  study.invalidate();
  assert.equal(study.start(null, 'reading').nextDueAt, now + 20);
  assert.equal(study.startDeck(child, 'reading').nextDueAt, release);
  const waiting = study.startDeck(parent, 'reading');
  assert.equal(waiting.item, null);
  assert.equal(waiting.nextDueAt, release);
  at(release - 1);
  assert.equal(study.refresh('reading').item, null);
  at(release);
  assert.equal(study.refresh('reading').item.id, id);
});

test('手动搁置、撤销与跨学习日解禁不会改写待办原到期或沿用旧唤醒点', async t => {
  const { db, study, now, parent, child, add, at } = await fixture(t);
  const due = now - 1000;
  const id = add(child, '搁置', due);
  const state = () => db.query('SELECT due_at,buried_until FROM reading_state WHERE node_id=?').get(id);
  const bury = s => study.buryActive({ sessionId: s.sessionId, token: s.item.token, revision: s.item.revision });
  const open = study.startDeck(parent, 'reading');
  assert.equal(open.item.id, id);
  const first = bury(open);
  assert.equal(first.study.item, null);
  assert.equal(first.study.nextDueAt, state().buried_until);
  assert.equal(state().due_at, due);
  const restored = study.undoBury(first.change, open.sessionId);
  assert.equal(restored.item.id, id);
  assert.notEqual(restored.item.token, open.item.token);
  assert.equal(restored.nextDueAt, due);
  const second = bury(restored);
  const day = new Date(now);
  day.setDate(day.getDate() + 1);
  day.setHours(study.config().settings.dayStartHour, 0, 0, 0);
  assert.equal(second.study.nextDueAt, day.getTime());
  at(day.getTime() - 1);
  assert.equal(study.refresh('reading').item, null);
  at(day.getTime());
  assert.equal(study.refresh('reading').item.id, id);
  assert.equal(state().due_at, due);
});

test('待办时间下界保留旧记录的零值语义，不假定到期和解禁都在当前日期之后', async t => {
  const { db, study, now, parent, add } = await fixture(t);
  const id = add(parent, '零点', 0);
  add(parent, '延至将来', now - 1000, now + 1000);
  assert.equal(study.startDeck(parent, 'reading').nextDueAt, now + 1000);
  db.query('UPDATE reading_state SET due_at=-2,buried_until=0 WHERE node_id=?').run(id);
  study.invalidate();
  assert.equal(study.startDeck(parent, 'reading').nextDueAt, null);
});

test('待办快照在无搁置时按已有搁置索引做范围查找，缺少该索引仍能读库', async t => {
  const { db, study, now, parent, add } = await fixture(t);
  add(parent, '到期', now + 3000);
  const query = db.query.bind(db);
  const reads = [];
  db.query = sql => {
    if (/SELECT MIN\(s\.buried_until\) AS due_at FROM reading_state s|ORDER BY s\.buried_until LIMIT/i.test(sql)) {
      reads.push(sql);
    }
    return query(sql);
  };
  try {
    assert.equal(study.start(null, 'reading').nextDueAt, now + 3000);
  } finally {
    db.query = query;
  }
  assert.equal(reads.length, 1);
  const args = Array.from(reads[0].matchAll(/\?/g), () => now + 3000);
  const plan = query('EXPLAIN QUERY PLAN ' + reads[0]).all(...args).map(row => row.detail).join(' | ');
  assert.match(plan, /SEARCH s USING (?:COVERING )?INDEX reading_buried \(buried_until>\?/i);
  assert.match(plan, /SEARCH s USING COVERING INDEX idx_reading_state_due_cover \(due_at<\?/i);
  assert.doesNotMatch(plan, /USE TEMP B-TREE/i);
  db.db.exec('DROP INDEX reading_buried');
  add(parent, '刚同步的较早解禁', now - 1000, now + 1000);
  assert.equal(study.start(null, 'reading').nextDueAt, now + 1000);
});

test('全局索引前段都在别处时，保留窗口以外与边界同毫秒的目录内解禁', async t => {
  const { db, study, now, parent, child, other, add, at } = await fixture(t);
  const release = now + 60_000;
  db.transaction(() => {
    for (let i = 0; i < 64; i++) add(other, '旁支' + i, now - 100, release);
  });
  const id = add(child, '目标', now - 100, release);
  add(parent, '普通首项', release + 1);
  const earlier = db.query(
    'SELECT COUNT(*) AS n FROM reading_state WHERE buried_until=? AND rowid<(SELECT rowid FROM reading_state WHERE node_id=?)',
  ).get(release, id);
  assert.equal(earlier.n, 64);
  const waiting = study.startDeck(parent, 'reading');
  assert.equal(waiting.item, null);
  assert.equal(waiting.nextDueAt, release);
  at(release);
  const active = study.refresh('reading');
  assert.equal(active.item.id, id);
  assert.equal(active.counts.readingDue, 1);
});

test('大批停用项不得遮住唯一有效的解禁，即使没有普通首项', async t => {
  const { db, study, now, parent, add } = await fixture(t);
  db.transaction(() => {
    for (let i = 0; i < 64; i++) add(parent, '已停' + i, now - 100, now + 1 + i, 0);
  });
  assert.equal(study.start(null, 'reading').nextDueAt, null);
  add(parent, '仅剩', now - 100, now + 100);
  const waiting = study.start(null, 'reading');
  assert.equal(waiting.item, null);
  assert.equal(waiting.nextDueAt, now + 100);
});
