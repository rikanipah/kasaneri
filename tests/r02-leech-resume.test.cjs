// 已中止的父子短期跨重启恢复，保留父卡重学步，独立先修条件不得被绕过。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { openLibraryV48, StudyService } = require('../dist/storage-test.cjs');

const day = 86400000;
const credentials = ({ sessionId, item: { token, revision } }) => ({ sessionId, token, revision });

test('子卡暂停跨重启，父卡恢复重学且只记一次遗忘', t => run(t, 'D'));
test('子卡暂停跨重启，全部先修达标才恢复原重学步', t => run(t, 'D+E'));
test('暂停复合撤销保护并恢复自定义待办参数', t => run(t, 'undo'));
test('暂停复合撤销恢复原先不存在的待办来源', t => run(t, 'missing'));

async function run(t, mode) {
  const multiple = mode === 'D+E';
  const undo = mode === 'undo' || mode === 'missing';
  const root = mkdtempSync(join(tmpdir(), 'leech-resume-'));
  let db, study, now = new Date(2026, 10, 12, 12).getTime();
  t.after(() => {
    db?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  async function reopen() {
    db?.close();
    db = (await openLibraryV48(join(root, 'library'), join(root, 'backup'), now)).repository;
    study = await StudyService.create(db, () => now);
  }
  await reopen();
  const cfg = study.config();
  await study.saveConfig({
    shortcuts: cfg.shortcuts,
    settings: {
      ...cfg.settings, fsrsVersion: 'FSRS-6', fsrsWeights: [], leechThreshold: 2, leechAction: 'suspend',
      prerequisiteReviewDays: 4, enableShortTerm: true, relearningSteps: ['10m'], learnAheadMinutes: 0,
      loadBalance: false, reviewFuzz: false, learningStepFuzz: false, reviewOrder: 'due',
    },
  });
  const parentId = db.create({ kind: 'folder', title: '解锁续学' }).node.id;
  await study.hierarchyChanged();
  function seed(title, lapses = 0) {
    const id = db.create({ kind: 'cloze', title, parentId, content: '题目', answer: '答案' }).node.id;
    study.register(id);
    study.setEnabled(id, true);
    const due = now - 1000;
    const state = {
      cardId: id, state: 2, scheduleStatus: 'review', stability: 20, difficulty: 5, reps: 5, lapses,
      scheduledDays: 5, finalIntervalDays: 5, learningStep: 0, dayLearning: 0,
      dueAt: new Date(due), lastReviewAt: new Date(due - 5 * day),
    };
    db.query(`UPDATE review_cards SET state=?,due_at=?,stage=2,learning_step=0,day_learning=0,
      reps=5,lapses=?,scheduled_days=5,last_review_at=? WHERE node_id=?`)
      .run(JSON.stringify(state), due, lapses, due - 5 * day, id);
    return id;
  }
  const B = seed('B'), D = seed('D', 1), E = multiple ? seed('E') : null, Q = seed('Q');
  for (const child of E ? [D,E] : [D])
    study.setPrerequisite({ id: B, prerequisiteId: child, mode: 'require', expected: null });
  study.invalidate();
  const row = id => db.query('SELECT state,stage,lapses,reps,due_at,enabled FROM review_cards WHERE node_id=?').get(id);
  const ratings = id => db.query('SELECT rating FROM review_log WHERE node_id=? AND undone_at IS NULL ORDER BY rowid')
    .all(id).map(r => r.rating);
  const leech = id => !!db.query("SELECT 1 FROM node_tags WHERE node_id=? AND tag='leech'").get(id);
  study.start(null, 'cards');
  const input = credentials(study.focus(B, 'cards'));
  const choices = study.againDependents(input);
  assert.equal(choices.length, E ? 2 : 1);
  const selected = choices.find(card => card.id === D);
  const key = 'todoOrigin:' + D;
  if (mode === 'missing') db.query('DELETE FROM settings WHERE key=?').run(key);
  if (mode === 'undo') db.setSetting(key, { read: 7, later: 3, sort: 11, paused: false });
  const original = db.getSetting(key);
  const initial = [row(B),row(D)];
  const next = study.grade({ ...input, rating: 1, againChildren: [{ id: D, revision: selected.revision }] });
  const waiting = row(B);
  assert.equal(waiting.stage, 3);
  assert.equal(waiting.lapses, 1);
  assert.equal(row(D).lapses, 2);
  assert.ok(leech(D) && !leech(B));
  assert.ok(study.nodeState(D).pushEnabled && !study.nodeState(D).reviewEnabled);
  assert.ok(study.prerequisites(B).blocked);
  assert.ok([Q,E].includes(next.item?.id));
  if (undo) {
    const paused = db.getSetting(key);
    assert.equal(paused.paused, true);
    const changed = { ...paused, sort: paused.sort + 1 };
    db.setSetting(key, changed);
    const pending = [row(B), row(D)];
    assert.throws(() => study.undo(), /推送状态/);
    assert.deepEqual([row(B), row(D)], pending);
    assert.deepEqual(db.getSetting(key), changed);
    assert.deepEqual([ratings(B), ratings(D)], [[1], [1]]);
    assert.ok(leech(D));
    db.setSetting(key, paused);
    study.undo();
    await reopen();
    assert.deepEqual(db.getSetting(key), original);
    assert.deepEqual([row(B), row(D)], initial);
    assert.deepEqual([ratings(B), ratings(D)], [[], []]);
    assert.ok(!leech(D));
    return;
  }
  if (E) {
    assert.deepEqual(ratings(E), []);
    study.setEnabled(E, false);
  }
  now = Math.max(waiting.due_at, row(D).due_at) + day;
  await reopen();
  assert.equal(study.start(null, 'cards').item?.id, Q);
  study.setEnabled(D, true, 'preserve');
  const resumedChild = study.start(null, 'cards');
  assert.equal(resumedChild.item?.id, D);
  study.grade({ ...credentials(resumedChild), rating: 4 });
  assert.equal(row(D).stage, 2);
  assert.deepEqual(ratings(D), [1,4]);
  assert.ok(study.prerequisites(B).cards.find(card => card.id === D)?.mastered);
  assert.deepEqual(row(B), waiting);
  if (E) {
    assert.ok(study.prerequisites(B).blocked, 'E 仍暂停，不能因 D 达标提前解锁');
    assert.notEqual(study.start(null, 'cards').item?.id, B);
    study.setEnabled(E, true, 'preserve');
    assert.deepEqual(ratings(E), []);
  }
  assert.equal(study.prerequisites(B).blocked, false);
  await reopen();
  const resumed = study.start(null, 'cards');
  assert.equal(resumed.item?.id, B);
  assert.deepEqual(row(B), waiting);
  assert.deepEqual(ratings(B), [1]);
  study.grade({ ...credentials(resumed), rating: 3 });
  assert.equal(row(B).stage, 2);
  assert.equal(row(B).lapses, 1);
  assert.equal(row(B).reps, waiting.reps + 1);
  assert.deepEqual(ratings(B), [1,3]);
  assert.deepEqual(ratings(D), [1,4]);
  assert.ok(!leech(B) && leech(D));
}
