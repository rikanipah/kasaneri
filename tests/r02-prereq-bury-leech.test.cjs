// R02：直接先修父卡搁置（保留原到期）、解除/到期/撤销保留原排程，以及子卡 leech 待办暂停中止整体短期。
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtempSync, mkdirSync } = require('node:fs'), os = require('node:os');
const { join } = require('node:path');
const { Repository, StudyService, DEFAULT_SETTINGS } = require('../dist/storage-test.cjs');

DEFAULT_SETTINGS.learnAheadMinutes = 0;
DEFAULT_SETTINGS.directoryDispersion = false;
DEFAULT_SETTINGS.learningStepFuzz = false;
DEFAULT_SETTINGS.reviewFuzz = false;

const root = os.tmpdir();
mkdirSync(root, { recursive: true });
const DAY = 86400000;

function library() {
  return new Repository(join(mkdtempSync(join(root, 'r02-prereq-')), 'library'));
}
function ready(db, node) {
  db.save({ id: node.id, revision: node.revision, content: '问题', answer: '答案' });
  return node;
}
function dayStart(now, hour) {
  const d = new Date(now);
  d.setUTCHours(hour, 0, 0, 0);
  if (d.getTime() > now) d.setUTCDate(d.getUTCDate() - 1);
  return d.getTime();
}
function nextDayStart(now, hour) {
  const d = new Date(dayStart(now, hour));
  d.setUTCDate(d.getUTCDate() + 1);
  d.setUTCHours(hour, 0, 0, 0);
  return d.getTime();
}
function seedReview(db, id, opts = {}) {
  const {
    dueAt,
    stage = 2,
    intervalDays = 5,
    lapses = 0,
    reps = 5,
    dayLearning = 0,
    learningStep = 0,
    lastReviewAt = dueAt - intervalDays * DAY,
  } = opts;
  const state = {
    cardId: id,
    state: stage,
    scheduleStatus: stage === 2 ? 'review' : stage === 0 ? 'new' : 'learning',
    stability: stage === 2 ? 20 : 1,
    difficulty: 5,
    reps,
    lapses,
    scheduledDays: intervalDays,
    dueAt: new Date(dueAt).toISOString(),
    lastReviewAt: new Date(lastReviewAt).toISOString(),
    finalIntervalDays: intervalDays,
    learningStep,
    dayLearning,
  };
  db.query(
    `UPDATE review_cards SET state=?,algorithm_version='ts-fsrs/6.0.0:FSRS-6',due_at=?,stage=?,enabled=1,
       day_learning=?,learning_step=?,lapses=?,reps=?,scheduled_days=?,last_review_at=?,buried_until=0
     WHERE node_id=?`,
  ).run(JSON.stringify(state), dueAt, stage, dayLearning, learningStep, lapses, reps, intervalDays, lastReviewAt, id);
  db.query("DELETE FROM node_tags WHERE node_id=? AND tag IN ('buried','leech','hold')").run(id);
  db.query('UPDATE reading_state SET enabled=0,buried_until=0 WHERE node_id=?').run(id);
}
function seedReading(db, id, { dueAt, intervalMs = 0, reps = 0, lastReadAt = null }) {
  db.query('UPDATE reading_state SET due_at=?,enabled=1,interval_ms=?,reps=?,last_read_at=?,buried_until=0 WHERE node_id=?')
    .run(dueAt, intervalMs, reps, lastReadAt, id);
}
const reviewRow = (db, id) => db.query('SELECT * FROM review_cards WHERE node_id=?').get(id);
const readingRow = (db, id) => db.query('SELECT * FROM reading_state WHERE node_id=?').get(id);
const hasTag = (db, id, tag) => Boolean(db.query('SELECT 1 FROM node_tags WHERE node_id=? AND tag=?').get(id, tag));
const grade = (service, snap, rating, extra = {}) =>
  service.grade({ sessionId: snap.sessionId, token: snap.item.token, revision: snap.item.revision, rating, ...extra });

async function makeService(db, nowRef, overrides = {}) {
  const study = await StudyService.create(db, () => nowRef.now);
  const cfg = study.config();
  await study.saveConfig({
    settings: {
      ...cfg.settings,
      enableShortTerm: true,
      learningSteps: ['1m'],
      relearningSteps: ['10m'],
      leechThreshold: 2,
      leechAction: 'suspend',
      learnAheadMinutes: 20,
      loadBalance: false,
      directoryDispersion: false,
      learningStepFuzz: false,
      reviewFuzz: false,
      reviewOrder: 'due',
      prerequisiteReviewDays: 4,
      ...overrides,
    },
    shortcuts: cfg.shortcuts,
  });
  return study;
}

test('R02-1 直接先修父卡搁置：三项全局默认开启，覆盖新卡/日内短步/跨日学习/常规复习，保原到期且不级联', async () => {
  const variants = [
    { stage: 0, dayLearning: 0, key: 'buryNew' },
    { stage: 2, dayLearning: 0, key: 'buryReview' },
    { stage: 1, dayLearning: 0, key: 'buryLearning', name: '日内短步 learning' },
    { stage: 3, dayLearning: 0, key: 'buryLearning', name: '日内短步 relearning' },
    { stage: 1, dayLearning: 1, key: 'buryLearning', name: '跨日学习 day_learning' },
  ];
  for (const variant of variants) {
    for (const switchOn of [true, false]) {
      const db = library();
      const nowRef = { now: Date.UTC(2026, 11, 15, 6, 0, 0) };
      try {
        const folder = db.create({ kind: 'folder', title: '牌组' }).node;
        const { stage, dayLearning, key } = variant;
        const D = ready(db, db.create({ kind: 'cloze', parentId: folder.id, title: '子卡D' }).node);
        const B = ready(db, db.create({ kind: 'cloze', parentId: folder.id, title: '父卡B' }).node);
        const A = ready(db, db.create({ kind: 'cloze', parentId: folder.id, title: '祖父A' }).node);
        const study = await makeService(db, nowRef, { [key]: switchOn });
        const cfg = study.config();
        assert.equal(cfg.settings.buryNew, key === 'buryNew' ? switchOn : true);
        assert.equal(cfg.settings.buryReview, key === 'buryReview' ? switchOn : true);
        assert.equal(cfg.settings.buryLearning, key === 'buryLearning' ? switchOn : true);
        study.setPrerequisite({ id: B.id, prerequisiteId: D.id, mode: 'require', expected: null });
        study.setPrerequisite({ id: A.id, prerequisiteId: B.id, mode: 'require', expected: null });
        for (const c of [D, B, A]) study.setEnabled(c.id, true);
        seedReview(db, D.id, { dueAt: nowRef.now - 1000, stage: 2, intervalDays: 5 });
        seedReview(db, B.id, {
          dueAt: stage === 0 ? nowRef.now - 500 : nowRef.now - 2000,
          stage,
          intervalDays: stage === 2 ? 5 : 1,
          dayLearning,
          reps: stage === 0 ? 0 : 3,
          lastReviewAt: nowRef.now - DAY,
        });
        seedReview(db, A.id, { dueAt: nowRef.now - 1000, stage: 2, intervalDays: 5 });
        study.invalidate();
        if (stage === 2) assert.equal(study.prerequisites(A.id).blocked, false);
        study.start();
        const snap = study.focus(D.id);
        assert.equal(snap.item.id, D.id);
        const bBefore = reviewRow(db, B.id);
        const aBefore = reviewRow(db, A.id);
        grade(study, snap, 3);
        const bAfter = reviewRow(db, B.id);
        const label = (variant.name || 'stage ' + stage) + ' switch=' + switchOn;
        assert.equal(hasTag(db, B.id, 'buried'), switchOn, label + '：仅对应开关开启时搁置父卡');
        if (switchOn) {
          assert.equal(Number(bAfter.buried_until), nextDayStart(nowRef.now, cfg.settings.dayStartHour), label + '：搁置至下一学习日');
          assert.equal(Number(bAfter.due_at), Number(bBefore.due_at), label + '：不改写父卡原到期日');
          assert.equal(String(bAfter.state), String(bBefore.state), label + '：不改父卡算法状态');
          assert.equal(Number(bAfter.stage), Number(bBefore.stage));
          assert.equal(hasTag(db, A.id, 'buried'), false, label + '：不级联搁置祖父卡');
          assert.equal(Number(reviewRow(db, A.id).due_at), Number(aBefore.due_at), '祖父到期日不变');
          if (stage === 2) assert.equal(study.prerequisites(A.id).blocked, true, label + '：B 搁置后 A 受先修父卡锁定');
        } else {
          assert.equal(hasTag(db, A.id, 'buried'), false);
          assert.equal(Number(bAfter.buried_until), 0);
        }
      } finally {
        db.close();
      }
    }
  }
});

test('R02-2 反向不搁置且未达标仅锁定；撤销评价解除自动搁置并完整保留父卡原排程', async () => {
  const db = library();
  const nowRef = { now: Date.UTC(2026, 11, 15, 6, 0, 0) };
  try {
    const folder = db.create({ kind: 'folder', title: '牌组' }).node;
    const D = ready(db, db.create({ kind: 'cloze', parentId: folder.id, title: '子卡D' }).node);
    const B = ready(db, db.create({ kind: 'cloze', parentId: folder.id, title: '父卡B' }).node);
    const study = await makeService(db, nowRef);
    study.setPrerequisite({ id: B.id, prerequisiteId: D.id, mode: 'require', expected: null });
    study.setEnabled(B.id, true);
    study.setEnabled(D.id, true);
    seedReview(db, D.id, { dueAt: nowRef.now - 1000, stage: 2, intervalDays: 5 });
    seedReview(db, B.id, { dueAt: nowRef.now - 1000, stage: 2, intervalDays: 5 });
    study.invalidate();
    study.start();
    const snap = study.focus(B.id);
    grade(study, snap, 3);
    assert.equal(hasTag(db, D.id, 'buried'), false, '评价父卡不得反向搁置子卡');
    // 子卡重来掉出复习态：父卡被锁定，不贴搁置
    const dSnap = study.focus(D.id);
    grade(study, dSnap, 1);
    assert.equal(hasTag(db, B.id, 'buried'), false, '子卡未达标时只能锁定父卡，不得贴搁置');
    assert.equal(study.prerequisites(B.id).blocked, true);
  } finally {
    db.close();
  }
});

test('R02-3 同日先出先修子卡；评价达标子卡搁置直接父卡且不级联；撤销评价还原父卡原排程', async () => {
  const db = library();
  const nowRef = { now: Date.UTC(2026, 11, 15, 6, 0, 0) };
  try {
    const folder = db.create({ kind: 'folder', title: '牌组' }).node;
    const D = ready(db, db.create({ kind: 'cloze', parentId: folder.id, title: '子卡D' }).node);
    const B = ready(db, db.create({ kind: 'cloze', parentId: folder.id, title: '父卡B' }).node);
    const A = ready(db, db.create({ kind: 'cloze', parentId: folder.id, title: '祖父A' }).node);
    const study = await makeService(db, nowRef);
    study.setPrerequisite({ id: B.id, prerequisiteId: D.id, mode: 'require', expected: null });
    study.setPrerequisite({ id: A.id, prerequisiteId: B.id, mode: 'require', expected: null });
    for (const c of [D, B, A]) study.setEnabled(c.id, true);
    seedReview(db, D.id, { dueAt: nowRef.now - 1000, stage: 2, intervalDays: 5 });
    seedReview(db, B.id, { dueAt: nowRef.now - 1000, stage: 2, intervalDays: 5 });
    seedReview(db, A.id, { dueAt: nowRef.now - 1000, stage: 2, intervalDays: 5 });
    study.invalidate();
    const open = study.start();
    assert.equal(open.item.id, D.id, '同日到期必须先出先修子卡 D 再出父卡 B');
    const bBefore = reviewRow(db, B.id);
    const aBefore = reviewRow(db, A.id);
    grade(study, open, 3);
    const bAfter = reviewRow(db, B.id);
    assert.equal(hasTag(db, B.id, 'buried'), true);
    assert.equal(Number(bAfter.due_at), Number(bBefore.due_at));
    assert.equal(String(bAfter.state), String(bBefore.state));
    assert.equal(Number(bAfter.buried_until), nextDayStart(nowRef.now, study.config().settings.dayStartHour));
    assert.equal(hasTag(db, A.id, 'buried'), false, '不级联搁置祖父 A');
    assert.equal(Number(reviewRow(db, A.id).due_at), Number(aBefore.due_at));
    assert.equal(Number(reviewRow(db, A.id).buried_until), 0);
    assert.equal(study.prerequisites(A.id).blocked, true, 'B 搁置期间 A 受先修锁定');
    const undone = study.undo(open.item.token);
    const bRestored = reviewRow(db, B.id);
    assert.equal(Number(bRestored.due_at), Number(bBefore.due_at));
    assert.equal(String(bRestored.state), String(bBefore.state));
    assert.equal(Number(bRestored.buried_until), 0);
    assert.equal(hasTag(db, B.id, 'buried'), false);
    assert.equal(study.prerequisites(A.id).blocked, false);
    assert.equal(undone.item.id, D.id);
  } finally {
    db.close();
  }
});

test('R02-4 待办卡与复习卡（原到期在未来/过去）搁置后手动解除、撤销、日切过期均保留原到期与算法状态', async () => {
  for (const kind of ['review', 'reading']) {
    for (const offset of [5 * DAY, -2 * DAY]) {
      const db = library();
      const nowRef = { now: Date.UTC(2026, 11, 15, 6, 0, 0) };
      try {
        const folder = db.create({ kind: 'folder', title: '牌组' }).node;
        let id, rowOf, snapshotOf;
        if (kind === 'review') {
          const D = ready(db, db.create({ kind: 'cloze', parentId: folder.id, title: '复习卡' }).node);
          id = D.id;
          const study = await makeService(db, nowRef);
          study.setEnabled(id, true);
          seedReview(db, id, { dueAt: nowRef.now + offset, stage: 2, intervalDays: 5 });
          rowOf = () => reviewRow(db, id);
          snapshotOf = r => ({ due: Number(r.due_at), state: String(r.state), stage: Number(r.stage), enabled: Number(r.enabled) });
          await runPreserveSuite(study, db, id, nowRef, rowOf, snapshotOf);
        } else {
          const T = db.create({ kind: 'topic', parentId: folder.id, title: '待办卡' }).node;
          id = T.id;
          const study = await makeService(db, nowRef);
          study.register(id);
          seedReading(db, id, { dueAt: nowRef.now + offset, intervalMs: 3 * DAY, reps: 2, lastReadAt: nowRef.now - DAY });
          rowOf = () => readingRow(db, id);
          snapshotOf = r => ({ due: Number(r.due_at), reps: Number(r.reps), interval: Number(r.interval_ms), enabled: Number(r.enabled) });
          await runPreserveSuite(study, db, id, nowRef, rowOf, snapshotOf);
        }
      } finally {
        db.close();
      }
    }
  }
});

async function runPreserveSuite(study, db, id, nowRef, rowOf, snapshotOf) {
  const before = snapshotOf(rowOf());
  const change = study.bury(id);
  assert.equal(hasTag(db, id, 'buried'), true);
  assert.ok(Number(rowOf().buried_until) > nowRef.now);
  assert.deepEqual(snapshotOf(rowOf()), before, '搁置本身只写 buried_until 与标签');
  study.unbury(id);
  assert.equal(hasTag(db, id, 'buried'), false);
  assert.equal(Number(rowOf().buried_until), 0);
  assert.deepEqual(snapshotOf(rowOf()), before, '手动解除必须保留原到期日');
  const undoChange = study.bury(id);
  assert.equal(hasTag(db, id, 'buried'), true);
  study.undoBury(undoChange, '');
  assert.equal(hasTag(db, id, 'buried'), false);
  assert.equal(Number(rowOf().buried_until), 0);
  assert.deepEqual(snapshotOf(rowOf()), before, '撤销搁置必须保留原到期日');
  const c2 = study.bury(id);
  assert.equal(hasTag(db, id, 'buried'), true);
  const next = nextDayStart(nowRef.now, study.config().settings.dayStartHour);
  nowRef.now = next + 1000;
  study.counts();
  assert.equal(hasTag(db, id, 'buried'), false, '日切过期自动移除搁置标签');
  assert.equal(Number(rowOf().buried_until), 0);
  assert.deepEqual(snapshotOf(rowOf()), before, '日切解除必须保留原到期与算法状态');
  assert.ok(c2 && c2.id === id);
}

test('R02-5 多级先修动态回锁：搁置的先修子卡不算达标，父卡与祖父依次锁定，解除后逐级解锁', async () => {
  const db = library();
  const nowRef = { now: Date.UTC(2026, 11, 15, 6, 0, 0) };
  try {
    const folder = db.create({ kind: 'folder', title: '牌组' }).node;
    const D = ready(db, db.create({ kind: 'cloze', parentId: folder.id, title: '子D' }).node);
    const B = ready(db, db.create({ kind: 'cloze', parentId: folder.id, title: '父B' }).node);
    const A = ready(db, db.create({ kind: 'cloze', parentId: folder.id, title: '祖父A' }).node);
    const study = await makeService(db, nowRef);
    study.setPrerequisite({ id: B.id, prerequisiteId: D.id, mode: 'require', expected: null });
    study.setPrerequisite({ id: A.id, prerequisiteId: B.id, mode: 'require', expected: null });
    for (const c of [D, B, A]) study.setEnabled(c.id, true);
    seedReview(db, D.id, { dueAt: nowRef.now - 1000, stage: 2, intervalDays: 5 });
    seedReview(db, B.id, { dueAt: nowRef.now - 1000, stage: 2, intervalDays: 5 });
    seedReview(db, A.id, { dueAt: nowRef.now - 1000, stage: 2, intervalDays: 5 });
    study.invalidate();
    assert.equal(study.prerequisites(B.id).blocked, false);
    assert.equal(study.prerequisites(A.id).blocked, false);
    study.bury(D.id);
    assert.equal(study.prerequisites(B.id).cards[0].mastered, false, '搁置中的先修子卡不算达标');
    assert.equal(study.prerequisites(B.id).blocked, true);
    assert.equal(study.prerequisites(A.id).blocked, true, '多级回锁必须级联到祖父');
    assert.equal(hasTag(db, B.id, 'buried'), false, '回锁不是搁置');
    assert.equal(hasTag(db, A.id, 'buried'), false);
    study.unbury(D.id);
    assert.equal(study.prerequisites(B.id).blocked, false);
    assert.equal(study.prerequisites(A.id).blocked, false);
    // 重复勾选同一子卡必须拒绝且不重复计分
    study.start();
    const onB = study.focus(B.id);
    const choices = study.againDependents({ sessionId: onB.sessionId, token: onB.item.token, revision: onB.item.revision });
    assert.deepEqual(choices.map(c => c.id), [D.id]);
    const dup = [choices[0], choices[0]].map(({ id: cid, revision }) => ({ id: cid, revision }));
    assert.throws(
      () => study.grade({ sessionId: onB.sessionId, token: onB.item.token, revision: onB.item.revision, rating: 1, againChildren: dup }),
      /已变化/,
      '同一请求重复勾选同一子卡必须拒绝且不重复计分',
    );
    assert.equal(Number(reviewRow(db, D.id).lapses), 0, '被拒绝的重复勾选不得写入评分');
  } finally {
    db.close();
  }
});

test('R02-6 子卡 leech 待办暂停分支：D 转待办并打标，B 保留重学并锁定退出当前短期，继续推其他卡 Q；日后 D 达标 B 解锁续学不二次计遗忘', async () => {
  const db = library();
  const nowRef = { now: Date.UTC(2026, 11, 15, 6, 0, 0) };
  try {
    const folder = db.create({ kind: 'folder', title: '牌组' }).node;
    const D = ready(db, db.create({ kind: 'cloze', parentId: folder.id, title: '子卡D' }).node);
    const B = ready(db, db.create({ kind: 'cloze', parentId: folder.id, title: '父卡B' }).node);
    const Q = ready(db, db.create({ kind: 'cloze', parentId: folder.id, title: '其他Q' }).node);
    const study = await makeService(db, nowRef, { leechThreshold: 2, leechAction: 'suspend', prerequisiteReviewDays: 1 });
    study.setPrerequisite({ id: B.id, prerequisiteId: D.id, mode: 'require', expected: null });
    for (const c of [B, D, Q]) study.setEnabled(c.id, true);
    seedReview(db, B.id, { dueAt: nowRef.now - 1000, stage: 2, intervalDays: 5, lapses: 0 });
    seedReview(db, D.id, { dueAt: nowRef.now - 1000, stage: 2, intervalDays: 5, lapses: 1 });
    seedReview(db, Q.id, { dueAt: nowRef.now - 1000, stage: 2, intervalDays: 5, lapses: 0 });
    study.invalidate();
    study.start();
    const snap = study.focus(B.id);
    const choices = study.againDependents({ sessionId: snap.sessionId, token: snap.item.token, revision: snap.item.revision });
    assert.deepEqual(choices.map(c => c.id), [D.id]);
    const after = grade(study, snap, 1, { againChildren: choices.map(({ id, revision }) => ({ id, revision })) });
    const dRow = reviewRow(db, D.id);
    const bRow = reviewRow(db, B.id);
    assert.equal(Number(dRow.enabled), 0, 'D 暂停复习');
    assert.equal(Number(readingRow(db, D.id).enabled), 1, 'D 转入待办');
    assert.equal(hasTag(db, D.id, 'leech'), true, 'D 打上 leech 标签');
    assert.equal(Number(bRow.enabled), 1, 'B 不被暂停复习');
    assert.equal(Number(bRow.stage), 3, 'B 保留本次重来后的重学状态');
    assert.equal(Number(bRow.lapses), 1);
    assert.equal(hasTag(db, B.id, 'leech'), false);
    assert.equal(study.prerequisites(B.id).blocked, true, 'B 立即触发先修父卡锁定');
    assert.equal(after.item.id, Q.id, '中止父子捆绑短期并继续推送其他符合条件的复习卡 Q');
    // 即使 B 的重学步到点，只要 D 仍处于待办暂停，B 也不会被强推
    nowRef.now = Number(bRow.due_at) + 1000;
    const refreshed = study.start();
    assert.notEqual(refreshed.item?.id, B.id, '被锁定的 B 不得继续出现在当前短期');
    // D 日后重新回到复习并达标
    study.setEnabled(D.id, true);
    nowRef.now = Math.max(nowRef.now, Number(reviewRow(db, D.id).due_at) + 1000);
    let cur = study.start();
    assert.equal(cur.item.id, D.id, 'D 恢复复习并进入重学');
    grade(study, cur, 4);
    const dBack = reviewRow(db, D.id);
    assert.equal(Number(dBack.stage), 2, 'D 完成重学回到复习态');
    assert.equal(Number(dBack.enabled), 1);
    assert.equal(study.prerequisites(B.id).blocked, false, 'D 达标后 B 自动解锁');
    const logCount = () => Number(db.query('SELECT count(*) AS n FROM review_log WHERE node_id=? AND rating=1 AND undone_at IS NULL').get(B.id).n);
    assert.equal(logCount(), 1, 'B 解锁时不额外再记一次遗忘');
    const resumed = study.start();
    assert.equal(resumed.item?.id, B.id, 'B 从已保留的重学状态继续');
    assert.equal(Number(reviewRow(db, B.id).stage), 3, '解锁续学时保持重学状态');
    assert.equal(logCount(), 1);
  } finally {
    db.close();
  }
});

test('R02-7 子卡 leech 只标注分支：不中止短期，D 留在复习队列完成短期后继续推回 B', async () => {
  const db = library();
  const nowRef = { now: Date.UTC(2026, 11, 15, 6, 0, 0) };
  try {
    const folder = db.create({ kind: 'folder', title: '牌组' }).node;
    const D = ready(db, db.create({ kind: 'cloze', parentId: folder.id, title: '子卡D' }).node);
    const B = ready(db, db.create({ kind: 'cloze', parentId: folder.id, title: '父卡B' }).node);
    const study = await makeService(db, nowRef, { leechThreshold: 2, leechAction: 'tag', prerequisiteReviewDays: 1 });
    study.setPrerequisite({ id: B.id, prerequisiteId: D.id, mode: 'require', expected: null });
    for (const c of [B, D]) study.setEnabled(c.id, true);
    seedReview(db, B.id, { dueAt: nowRef.now - 1000, stage: 2, intervalDays: 5, lapses: 0 });
    seedReview(db, D.id, { dueAt: nowRef.now - 1000, stage: 2, intervalDays: 5, lapses: 1 });
    study.invalidate();
    study.start();
    const snap = study.focus(B.id);
    const choices = study.againDependents({ sessionId: snap.sessionId, token: snap.item.token, revision: snap.item.revision });
    const after = grade(study, snap, 1, { againChildren: choices.map(({ id, revision }) => ({ id, revision })) });
    const dRow = reviewRow(db, D.id);
    assert.equal(hasTag(db, D.id, 'leech'), true, '仅打 leech 标签');
    assert.equal(Number(dRow.enabled), 1, 'D 留在复习队列');
    assert.equal(Number(readingRow(db, D.id).enabled), 0, 'D 不转待办');
    assert.equal(after.item?.id, D.id, '不中止该项，短期继续接着推 D 的重学步');
    grade(study, after, 4);
    const resumed = study.snapshot();
    assert.equal(resumed.item?.id, B.id, 'D 完成短期后继续推回 B 的重学步');
    assert.equal(study.prerequisites(B.id).cards[0].mode, 'require');
  } finally {
    db.close();
  }
});

test('R02-8 复合撤销闭合：父卡重来并触发子卡 leech 待办暂停后一次撤销，父子排程、启用态、leech 标签与记录原子还原', async () => {
  const db = library();
  const nowRef = { now: Date.UTC(2026, 11, 15, 6, 0, 0) };
  try {
    const folder = db.create({ kind: 'folder', title: '牌组' }).node;
    const D = ready(db, db.create({ kind: 'cloze', parentId: folder.id, title: '子卡D' }).node);
    const B = ready(db, db.create({ kind: 'cloze', parentId: folder.id, title: '父卡B' }).node);
    const Q = ready(db, db.create({ kind: 'cloze', parentId: folder.id, title: '其他Q' }).node);
    const study = await makeService(db, nowRef, { leechThreshold: 2, leechAction: 'suspend', prerequisiteReviewDays: 1 });
    study.setPrerequisite({ id: B.id, prerequisiteId: D.id, mode: 'require', expected: null });
    for (const c of [B, D, Q]) study.setEnabled(c.id, true);
    seedReview(db, B.id, { dueAt: nowRef.now - 1000, stage: 2, intervalDays: 5, lapses: 0 });
    seedReview(db, D.id, { dueAt: nowRef.now - 1000, stage: 2, intervalDays: 5, lapses: 1 });
    seedReview(db, Q.id, { dueAt: nowRef.now - 1000, stage: 2, intervalDays: 5, lapses: 0 });
    study.invalidate();
    study.start();
    const snap = study.focus(B.id);
    const pick = r => ({
      state: String(r.state), due: Number(r.due_at), stage: Number(r.stage), enabled: Number(r.enabled),
      day: Number(r.day_learning), step: Number(r.learning_step), lapses: Number(r.lapses), reps: Number(r.reps),
      algo: String(r.algorithm_version), buried: Number(r.buried_until),
    });
    const pickRead = r => ({ due: Number(r.due_at), enabled: Number(r.enabled), reps: Number(r.reps), interval: Number(r.interval_ms), last: r.last_read_at });
    const bBefore = pick(reviewRow(db, B.id));
    const dBefore = pick(reviewRow(db, D.id));
    const dReadBefore = pickRead(readingRow(db, D.id));
    const choices = study.againDependents({ sessionId: snap.sessionId, token: snap.item.token, revision: snap.item.revision });
    grade(study, snap, 1, { againChildren: choices.map(({ id, revision }) => ({ id, revision })) });
    assert.equal(Number(reviewRow(db, D.id).enabled), 0);
    assert.equal(hasTag(db, D.id, 'leech'), true);
    const undone = study.undo();
    assert.deepEqual(pick(reviewRow(db, B.id)), bBefore, '父卡排程与状态完整还原');
    assert.deepEqual(pick(reviewRow(db, D.id)), dBefore, '子卡排程与复习启用态完整还原');
    assert.deepEqual(pickRead(readingRow(db, D.id)), dReadBefore, '子卡待办状态完整还原');
    assert.equal(hasTag(db, D.id, 'leech'), false, '子卡 leech 标签还原');
    const undoneLogs = db.query('SELECT node_id,undone_at FROM review_log WHERE undone_at IS NOT NULL').all();
    assert.deepEqual(new Set(undoneLogs.map(r => r.node_id)), new Set([B.id, D.id]), '父子评价日志一并标记撤销');
    const ops = db.query("SELECT node_id,undone_at FROM study_operations WHERE node_id IN (?,?) AND kind='fsrs'").all(B.id, D.id);
    assert.equal(ops.length, 2);
    assert.ok(ops.every(op => op.undone_at !== null), '父子操作记录一并标记撤销');
    assert.equal(study.prerequisites(B.id).blocked, false, '撤销后父卡恢复解锁');
    assert.equal(undone.item.id, B.id);
  } finally {
    db.close();
  }
});
