/** 从真实的新卡评价建立父子状态，验证反复勾选、组合撤销和后续记忆先修锁。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { join } = require('node:path');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { openLibraryV48, StudyService } = require('../dist/storage-test.cjs');

async function fixture(t, steps, threshold = 4) {
  const root = mkdtempSync(join(tmpdir(), 'r02-short-'));
  let now = +new Date(2026, 11, 12, 10);
  const db = (await openLibraryV48(join(root, 'library'), join(root, 'backup'), now)).repository;
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  const s = await StudyService.create(db, () => now);
  const cfg = s.config();
  await s.saveConfig({
    shortcuts: cfg.shortcuts,
    settings: {
      ...cfg.settings, enableShortTerm: true, relearningSteps: steps, prerequisiteReviewDays: threshold,
      leechThreshold: 2, leechAction: 'suspend', loadBalance: false, reviewFuzz: false, learningStepFuzz: false,
      buryLearning: true, buryReview: true, learnAheadMinutes: 20,
    },
  });
  const parentId = db.create({ kind: 'folder', title: '短期' }).node.id;
  await s.hierarchyChanged();
  const row = id => db.query('SELECT state,due_at,enabled,stage,lapses FROM review_cards WHERE node_id=?').get(id);
  const logs = id => db.query('SELECT rating,details FROM review_log WHERE node_id=? AND undone_at IS NULL ORDER BY rowid')
    .all(id).map(r => ({ rating: r.rating, ...JSON.parse(r.details) }));
  function grade(snapshot, rating, ids = []) {
    const { sessionId, item: { token, revision } } = snapshot;
    const input = { sessionId, token, revision };
    const choices = ids.length ? s.againDependents(input) : [];
    const againChildren = ids.map(id => ({ id, revision: choices.find(c => c.id === id).revision }));
    now += 1000;
    return s.grade({ ...input, rating, ...(ids.length ? { againChildren } : {}) });
  }
  function create(title) {
    const id = db.create({ parentId, kind: 'cloze', title }).node.id;
    s.register(id);
    s.setEnabled(id, true);
    const first = s.start();
    assert.equal(first.item?.id, id);
    grade(first, 4);
    s.stop();
    assert.equal(row(id).stage, 2);
    return id;
  }
  const B = create('父'), D = create('甲'), E = create('乙'), Q = create('其他');
  for (const child of [D, E]) s.setPrerequisite({ id: B, prerequisiteId: child, mode: 'require', expected: null });
  now = Math.max(...[B, D, E, Q].map(id => row(id).due_at)) + 3600000;
  s.start();
  const start = s.focus(B);
  assert.equal(start.item?.id, B);
  return { s, row, logs, grade, B, D, E, Q, start };
}

test('子卡重复勾选只重跑部分短期，首次加入的第二张子卡只计一次遗忘，父卡最后完成', async t => {
  const { s, row, logs, grade, B, D, E, Q, start } = await fixture(t, ['1m', '10m']);
  let card = grade(start, 1, [D]);
  assert.equal(card.item?.id, D);
  card = grade(card, 3);
  assert.equal(card.item?.id, D);
  card = grade(card, 3);
  assert.equal(card.item?.id, B);
  const settled = row(D);
  assert.ok(JSON.parse(settled.state).finalIntervalDays < 4);
  for (let round = 0; round < 2; round++) {
    card = grade(card, 1, [D, E]);
    const completed = [];
    for (let n = 0; n < 4; n++) {
      assert.ok([D, E].includes(card.item?.id));
      completed.push(card.item.id);
      const id = card.item.id;
      const preview = card.item.preview.find(x => x.rating === 3);
      card = grade(card, 3);
      assert.equal(row(id).due_at, preview.dueAt + (preview.days === undefined ? 1000 : 0));
    }
    assert.deepEqual(completed.sort(), [D, D, E, E].sort());
    assert.equal(card.item?.id, B);
    assert.deepEqual(row(D), settled);
    for (const id of [B, D, E]) {
      assert.equal(row(id).lapses, 1);
      assert.equal(row(id).enabled, 1);
      assert.equal(logs(id).filter(x => x.rating === 1 && !x.shortTermRepeat).length, 1);
      assert.ok(!s.cardInfo({ id }).tags.includes('leech'));
    }
  }
  card = grade(card, 3);
  assert.equal(card.item?.id, B);
  card = grade(card, 3);
  assert.equal(row(B).stage, 2);
  assert.ok(s.prerequisites(B).blocked, '整体短期完成后继续执行先修间隔门槛');
  assert.equal(card.item?.id, Q);
});

test('再次勾选后组合撤销恢复先前部分短期，重新提交仍不重复处罚', async t => {
  const { s, row, logs, grade, B, D, E, start } = await fixture(t, ['10m'], 1);
  const parent = grade(grade(start, 1, [D]), 3);
  assert.equal(parent.item?.id, B);
  const state = () => [B, D, E].map(id => ({ row: row(id), logs: logs(id) }));
  const previous = state();
  grade(parent, 1, [D, E]);
  const restored = s.undo();
  assert.equal(restored.item?.id, B);
  assert.deepEqual(state(), previous);
  const again = grade(restored, 1, [D]);
  assert.equal(again.item?.id, D);
  assert.equal(row(D).lapses, 1);
  const child = s.undo();
  assert.equal(child.item?.id, B);
  assert.deepEqual(state(), previous);
});

test('未勾选的另一张子卡被暂停，父卡恢复正常先修锁且不能继续提交', async t => {
  const { s, row, grade, B, D, E, start } = await fixture(t, ['10m']);
  const parent = grade(grade(start, 1, [D]), 3);
  assert.equal(parent.item?.id, B);
  const before = row(B);
  s.setEnabled(E, false);
  assert.throws(() => grade(parent, 3));
  assert.deepEqual(row(B), before);
  assert.ok(s.prerequisites(B).blocked);
});
