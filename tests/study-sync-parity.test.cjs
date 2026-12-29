// 普通回归使用当前构建；显式传入旧构建时，在同一份临时 Schema 48 基线上做双跑差分。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, cpSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const current = require('../dist/storage-test.cjs');
const now = new Date(2026, 11, 27, 12).getTime();

async function open(api, root, name) {
  const { repository: db } = await api.openLibraryV48(join(root, name), join(root, name + '-backup'), now);
  try {
    const service = await api.StudyService.create(db, () => now);
    assert.equal(service.config().settings.fsrsVersion, 'FSRS-6');
    return { db, service };
  } catch (e) { db.close(); throw e; }
}

async function seed(root) {
  const { db, service } = await open(current, root, 'seed');
  try {
    const parentId = db.create({ kind: 'folder', title: '回归' }).node.id;
    await service.hierarchyChanged();
    const add = kind => {
      const id = db.create({ kind, parentId, title: kind, content: '原文', answer: kind === 'cloze' ? '答案' : '' }).node.id;
      service.register(id);
      service.setEnabled(id, true);
      return id;
    };
    return { cards: add('cloze'), reading: add('material') };
  } finally { db.close(); }
}

async function exercise(api, root, name, ids, kind, action) {
  cpSync(join(root, 'seed'), join(root, name), { recursive: true, errorOnExist: true, force: false });
  const { db, service } = await open(api, root, name);
  const id = ids[kind], review = kind === 'cards';
  const state = () => ({ ...db.query(review
    ? 'SELECT state,stage,due_at,learning_step,day_learning,reps,enabled,buried_until,algorithm_version FROM review_cards WHERE node_id=?'
    : 'SELECT due_at,interval_ms,reps,enabled,last_read_at,buried_until FROM reading_state WHERE node_id=?').get(id) });
  const logs = () => db.query(review
    ? 'SELECT reviewed_at,rating,before_state,after_state,undone_at FROM review_log WHERE node_id=? ORDER BY rowid'
    : 'SELECT reviewed_at,action,undone_at FROM reading_log WHERE node_id=? ORDER BY rowid').all(id).map(r => ({...r}));
  try {
    const before = state();
    const session = service.start(null, kind);
    assert.equal(session.item?.id, id);
    const input = { sessionId: session.sessionId, token: session.item.token, revision: session.item.revision,
      ...(review ? { rating: action } : { action }) };
    service.grade(input);
    const after = state(), recorded = logs();
    assert.notDeepEqual(after, before);
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0][review ? 'rating' : 'action'], action);
    assert.equal(recorded[0].undone_at, null);
    service.grade(input);
    assert.deepEqual(logs(), recorded, '相同提交令牌不得重复记账');
    const restored = service.undo();
    assert.equal(restored.item?.id, id);
    assert.deepEqual(state(), before, '撤销须恢复之前的排程');
    const undone = logs();
    assert.ok(undone[0].undone_at);
    assert.equal(db.getNode(id).content, '原文');
    return { before, after, recorded, undone, restored: state() };
  } finally { db.close(); }
}

test('同步改造回归：FSRS-6 四档评分与待办操作的排程、日志、幂等和撤销', async t => {
  const root = mkdtempSync(join(tmpdir(), 'kn-study-parity-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const ids = await seed(root);
  const prior = process.env.KN_STUDY_BASELINE_BUNDLE ? require(resolve(process.env.KN_STUDY_BASELINE_BUNDLE)) : null;
  for (const action of [1, 2, 3, 4, 'read', 'later', 'dismiss']) {
    const kind = typeof action === 'number' ? 'cards' : 'reading';
    await t.test(`${kind}: ${action}`, async () => {
      const actual = await exercise(current, root, 'current-' + action, ids, kind, action);
      if (prior) assert.deepEqual(actual, await exercise(prior, root, 'baseline-' + action, ids, kind, action));
    });
  }
});
