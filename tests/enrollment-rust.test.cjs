const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const os = require('node:os');
const { join } = require('node:path');
const { Repository, StudyService, DEFAULT_SETTINGS, getRustCore } = require('../dist/storage-test.cjs');

DEFAULT_SETTINGS.learnAheadMinutes = 0;
DEFAULT_SETTINGS.directoryDispersion = false;
DEFAULT_SETTINGS.learningStepFuzz = false;
DEFAULT_SETTINGS.reviewFuzz = false;
DEFAULT_SETTINGS.loadBalance = false;

const roots = [];
test.after(() => {
  for (const dir of roots) try { rmSync(dir, { recursive: true, force: true }); } catch {}
});
function repo() {
  const dir = mkdtempSync(join(os.tmpdir(), 'kasaneri-enroll-rust-'));
  roots.push(dir);
  return new Repository(dir);
}
const base = new Date(2026, 11, 15, 12, 0, 0).getTime();

async function setup(now = () => base) {
  const db = repo();
  const service = await StudyService.create(db, now);
  const config = service.config();
  await service.saveConfig({
    settings: {
      ...config.settings,
      enableShortTerm: false,
      loadBalance: false,
      reviewFuzz: false,
      learningStepFuzz: false,
      directoryDispersion: false,
      learnAheadMinutes: 0,
    },
    shortcuts: config.shortcuts,
  });
  const folder = db.create({ kind: 'folder', title: '登记预览' }).node;
  return { db, service, folder };
}
function cloze(db, service, parentId, title) {
  const node = db.create({ parentId, kind: 'cloze', title }).node;
  db.save({ id: node.id, revision: 0, content: '问题', answer: '答案' });
  service.register(node.id);
  service.invalidate();
  return db.getNode(node.id);
}
function grade(service, open, rating = 4) {
  return service.grade({
    sessionId: open.sessionId,
    token: open.item.token,
    revision: open.item.revision,
    rating,
  });
}

test('登记预览单批经 Rust 判定并与现行口径一致', async () => {
  const { db, service, folder } = await setup();
  try {
    const fresh = cloze(db, service, folder.id, '新卡');
    const pausedLearned = cloze(db, service, folder.id, '已学暂停');
    service.setEnabled(pausedLearned.id, true);
    const open = service.start();
    assert.equal(open.item?.id, pausedLearned.id);
    grade(service, open);
    service.setEnabled(pausedLearned.id, false);
    const topic = db.create({ parentId: folder.id, kind: 'topic', title: '主题卡' }).node;
    const held = cloze(db, service, folder.id, '留存卡');
    service.setHold(held.id, true);

    const calls = [];
    const core = getRustCore();
    const original = core.domainCallJson.bind(core);
    core.domainCallJson = (op, argsJson) => {
      calls.push({ op, args: JSON.parse(argsJson) });
      return original(op, argsJson);
    };
    try {
      const preview = service.previewEnrollment([pausedLearned.id, fresh.id, pausedLearned.id, topic.id, held.id]);
      assert.deepEqual(preview, {
        total: 4,
        direct: 3,
        needChoice: 1,
        choiceIds: [pausedLearned.id],
      });
      assert.equal(calls.length, 1, '预览应单批跨桥一次');
      assert.equal(calls[0].op, 'lifecyclePlan');
      assert.equal(calls[0].args.op, 'previewEnrollment');
      assert.deepEqual(calls[0].args.ids, [pausedLearned.id, fresh.id, topic.id, held.id]);
      assert.deepEqual(Object.keys(calls[0].args.cards).sort(), [pausedLearned.id, fresh.id, topic.id, held.id].sort());
      assert.equal(calls[0].args.cards[pausedLearned.id].kind, 'cloze');
      assert.equal(calls[0].args.cards[pausedLearned.id].review.enabled, 0);
      assert.equal(calls[0].args.cards[pausedLearned.id].reading.enabled, 1);
      assert.equal(calls[0].args.cards[topic.id].kind, 'topic');
    } finally {
      core.domainCallJson = original;
    }

    assert.deepEqual(service.previewEnrollment([]), { total: 0, direct: 0, needChoice: 0, choiceIds: [] });
    assert.throws(() => service.previewEnrollment(['missing-card']), /卡片不存在/);
    assert.throws(() => service.previewEnrollment([folder.id]), /卡片不存在/);
  } finally {
    db.close();
  }
});

test('预览分类边界：双队列关闭需完成且未留存，预览只读', async () => {
  const { db, service, folder } = await setup();
  try {
    const learned = cloze(db, service, folder.id, '完成卡');
    service.setEnabled(learned.id, true);
    const open = service.start();
    assert.equal(open.item?.id, learned.id);
    grade(service, open);
    const snapshot = () => ({
      review: db.query('SELECT enabled,due_at,stage,state FROM review_cards WHERE node_id=?').get(learned.id),
      reading: db.query('SELECT enabled,due_at,interval_ms,reps,last_read_at FROM reading_state WHERE node_id=?').get(learned.id),
      ops: db.query('SELECT count(*) n FROM study_operations WHERE node_id=?').get(learned.id).n,
      logs: db.query('SELECT count(*) n FROM review_log WHERE node_id=?').get(learned.id).n,
    });
    assert.equal(service.previewEnrollment([learned.id]).needChoice, 0, '已在复习中无需再问');
    // 暂停后仍有记忆，reading 启用 -> 仍需选择
    service.setEnabled(learned.id, false);
    const before = snapshot();
    assert.equal(service.previewEnrollment([learned.id]).needChoice, 1);
    assert.deepEqual(snapshot(), before, '预览不得写入');
    assert.throws(() => service.setEnabledBatch([learned.id, learned.id], true), /重新确认/);
    assert.deepEqual(snapshot(), before, '批量启用缺少选择时必须回滚');
    // 完成待办（双队列均关闭）且未留存 -> 仍可选择；进入留存判断后不再提供选择
    assert.throws(() => service.gradeTreeReading({ id: learned.id, action: 'dismiss' }), /阅读操作无效/);
    const focused = service.start(null, 'reading', [learned.id]);
    assert.equal(focused.item?.id, learned.id);
    service.grade({ sessionId: focused.sessionId, token: focused.item.token, revision: focused.item.revision, action: 'dismiss' });
    service.stop('reading');
    assert.equal(service.nodeState(learned.id).dismissed, true);
    assert.equal(service.previewEnrollment([learned.id]).needChoice, 1);
    service.setHold(learned.id, true);
    assert.equal(service.previewEnrollment([learned.id]).needChoice, 0);
  } finally {
    db.close();
  }
});
