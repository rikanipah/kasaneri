/** 待办树主动处理独立于自动推送会话，撤销只还原目标卡的排程。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { openLibraryV48, StudyService } = require('../dist/storage-test.cjs');

async function fixture(t, limit = 2) {
  const dir = mkdtempSync(join(tmpdir(), 'tree-action-'));
  let now = +new Date(2026, 0, 5, 12);
  const { repository: db } = await openLibraryV48(join(dir, 'library'), join(dir, 'backup'), now);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const study = await StudyService.create(db, () => now);
  const cfg = study.config();
  await study.saveConfig({
    settings: { ...cfg.settings, readingPerDay: limit, readingInitialDays: 7, newCardWaitDays: 0 },
    shortcuts: cfg.shortcuts,
  });
  const parentId = db.create({ kind: 'folder', title: '目录' }).node.id;
  await study.hierarchyChanged();
  const make = (title, kind = 'topic') => {
    const { id } = db.create({ kind, parentId, title, content: '题', answer: kind === 'cloze' ? '答' : '' }).node;
    study.register(id);
    return id;
  };
  const schedule = id =>
    db.query('SELECT enabled,due_at,interval_ms,reps,last_read_at FROM reading_state WHERE node_id=?').get(id);
  const log = event => db.query('SELECT * FROM reading_log WHERE event_id=?').get(event);
  const act = (id, action, position) => {
    now += 10;
    const event = study.gradeTreeReading({ id, action, position });
    assert.equal(typeof event, 'string');
    const row = log(event);
    assert.equal(row.node_id, id);
    assert.equal(row.action, action);
    assert.equal(row.undone_at, null);
    assert.equal(JSON.parse(row.after_state).source, 'tree');
    return event;
  };
  return { db, study, make, parentId, schedule, log, act, tomorrow: () => (now += 86400000) };
}

test('无会话时提前稍后，撤销后保留原评价与撤销事实', async t => {
  const { study, make, act, schedule, log, tomorrow } = await fixture(t);
  const id = make('主动阅读', 'material');
  const first = act(id, 'read', 23);
  assert.equal(study.nodeState(id).readingPosition, 23);
  const before = schedule(id);
  assert.ok(before.due_at > tomorrow());
  const second = act(id, 'later');
  assert.notEqual(first, second);
  assert.equal(study.sessions.reading, null);
  study.undo(second);
  assert.deepEqual(schedule(id), before);
  assert.equal(log(first).undone_at, null);
  assert.ok(log(second).undone_at);
  assert.equal(study.sessions.reading, null);
});

test('主动完成其他卡与撤销不替换当前推送卡、不消耗凭据或额度', async t => {
  const { study, make, parentId, act, schedule } = await fixture(t);
  const ids = ['一', '二', '三', '四'].map(title => make(title));
  const { sessionId, item } = study.startDeck(parentId, 'reading');
  const id = ids.find(x => x !== item.id);
  const before = schedule(id);
  const verify = () => {
    const snap = study.snapshot();
    assert.equal(snap.sessionId, sessionId);
    assert.equal(snap.item.id, item.id);
    assert.equal(snap.item.token, item.token);
    assert.equal(snap.item.revision, item.revision);
    assert.equal(snap.counts.readingDue, 2);
  };
  const event = act(id, 'dismiss');
  assert.equal(study.nodeState(id).dismissed, true);
  verify();
  study.undo(event);
  assert.deepEqual(schedule(id), before);
  verify();
  const next = study.grade({ sessionId, token: item.token, revision: item.revision, action: 'read' });
  assert.equal(next.counts.readingDue, 1);
});

test('自动推送满额后仍可从树处理其他卡，撤销不返还自动额度', async t => {
  const { study, make, parentId, act, log } = await fixture(t, 1);
  const ids = ['甲', '乙', '丙'].map(title => make(title));
  const { sessionId, item } = study.startDeck(parentId, 'reading');
  const end = study.grade({ sessionId, token: item.token, revision: item.revision, action: 'read' });
  assert.equal(end.item, null);
  const event = act(
    ids.find(id => id !== item.id),
    'read',
  );
  assert.equal(study.snapshot().item, null);
  study.undo(event);
  assert.ok(log(event).undone_at);
  assert.equal(log(item.token).undone_at, null);
  assert.equal(study.startDeck(parentId, 'reading').item, null);
});

test('拒绝不存在的卡、文件夹、留存卡、复习卡和检测卡完成，不写排程及日志', async t => {
  const { db, study, make, parentId } = await fixture(t);
  const held = make('暂存');
  study.setHold(held, true);
  const active = make('复习', 'cloze');
  study.setEnabled(active, true);
  const cloze = make('待办检测', 'cloze');
  const snapshot = () =>
    ['reading_state', 'review_cards', 'reading_log', 'study_operations'].map(table =>
      db.query('SELECT * FROM ' + table).all(),
    );
  const before = snapshot();
  for (const id of ['missing-card', parentId, held, active]) {
    assert.throws(() => study.gradeTreeReading({ id, action: 'read', position: 23 }));
  }
  assert.throws(() => study.gradeTreeReading({ id: cloze, action: 'dismiss', position: 42 }));
  assert.deepEqual(snapshot(), before);
});

test('撤销后再评沿用原先的主动或推送来源，不继承当前卡来源', async t => {
  const { study, make, log } = await fixture(t, 2);
  for (let n = 0; n < 7; n++) make(String(n));
  const a = study.start(null, 'reading');
  const grade = ({ sessionId, item }, action = 'read') =>
    study.grade({ sessionId, token: item.token, revision: item.revision, action });
  const b = grade(a);
  const tree = study.focus(b.item.id, 'reading');
  assert.equal(grade(tree, 'soon').item.token, tree.item.token);
  assert.ok(grade(tree).item);
  const retry = study.undo(tree.item.token, tree.sessionId);
  assert.equal(grade(retry).counts.readingDue, 1);
  assert.equal(JSON.parse(log(retry.item.token).after_state).source, 'tree');
  study.focus(b.item.id, 'reading');
  const pushed = study.undo(a.item.token, a.sessionId);
  assert.equal(grade(pushed).counts.readingDue, 1);
  assert.equal(JSON.parse(log(pushed.item.token).after_state).source, 'push');
});

test('下一学习日边界上的推送历史不提前占用本日额度', async t => {
  const { study, make, db } = await fixture(t, 1);
  for (let n = 0; n < 4; n++) make(String(n));
  const { sessionId, item } = study.start(null, 'reading');
  study.grade({ sessionId, token: item.token, revision: item.revision, action: 'read' });
  const end = new Date(2026, 0, 6, study.config().settings.dayStartHour).getTime();
  for (const [when, remaining] of [
    [end, 1],
    [end - 1, 0],
  ]) {
    db.query('UPDATE reading_log SET reviewed_at=? WHERE event_id=?').run(when, item.token);
    study.invalidate();
    assert.equal(study.start(null, 'reading').counts.readingDue, remaining);
  }
});
