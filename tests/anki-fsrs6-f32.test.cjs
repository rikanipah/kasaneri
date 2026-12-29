const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DefaultScheduler } = require('ts-fsrs');
const {
  Repository,
  StudyService,
  fsrs6Float32ForgettingCurve,
  fsrs6Float32NextInterval,
  fsrs6Float32Step,
  wrapFsrs6Scheduler,
} = require('../dist/storage-test.cjs');

const UNSEEN_WEIGHTS = [
  [
    0.34, 1.48, 4.12, 11.8, 6.21, 0.72, 1.85, 0.04, 1.78, 0.21, 0.88, 2.04, 0.09, 0.34, 1.52, 0.28, 2.45, 0.52, 0.14,
    0.09, 0.27,
  ],
  [
    0.15, 0.92, 2.35, 8.1, 7.8, 0.42, 2.65, 0.008, 1.45, 0.38, 0.62, 1.82, 0.16, 0.29, 2.1, 0.19, 3.2, 0.68, 0.05, 0.12,
    0.48,
  ],
  [
    0.65, 2.1, 5.4, 15.2, 5.1, 1.05, 1.32, 0.11, 2.15, 0.12, 1.18, 2.31, 0.04, 0.46, 1.15, 0.41, 1.9, 0.35, 0.22, 0.04,
    0.14,
  ],
];

test('FSRS-6 单精度长历史多权重四档评分分别验证交互落盘与连续回放精度', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kn-fsrs6-f32-'));
  const repo = new Repository(dir);
  let now = new Date(Date.UTC(2026, 2, 1, 10, 0, 0)).getTime();
  try {
    const study = await StudyService.create(repo, () => now);
    const baseCfg = study.config();
    const ratings = [
      3, 4, 2, 3, 1, 3, 3, 4, 2, 3, 1, 2, 3, 4, 3, 3, 2, 1, 3, 4, 3, 2, 3, 3, 4, 1, 3, 2, 3, 4, 3, 3, 2, 3, 1, 3, 4, 3,
      2, 3, 3, 4, 2, 3, 1, 3, 3, 4, 2, 3,
    ];
    for (const [idx, weights] of UNSEEN_WEIGHTS.entries()) {
      const settings = {
        ...baseCfg.settings,
        fsrsVersion: 'FSRS-6',
        fsrsWeights: weights,
        enableShortTerm: true,
        learningSteps: [],
        relearningSteps: [],
        reviewFuzz: false,
        loadBalance: false,
        desiredRetention: 0.9,
        maximumInterval: 36500,
        dayStartHour: 4,
        leechThreshold: 0,
      };
      await study.saveConfig({ settings, shortcuts: baseCfg.shortcuts });
      const folder = repo.create({ kind: 'folder', title: '长历史验证-' + idx }).node;
      await study.hierarchyChanged();
      const card = repo.create({ kind: 'cloze', parentId: folder.id, title: '卡-' + idx }).node;
      repo.save({ id: card.id, revision: 0, content: '问题 ' + idx, answer: '答案 ' + idx });
      study.register(card.id);
      study.setEnabled(card.id, true);

      const refScheduler = wrapFsrs6Scheduler(
        await DefaultScheduler({
          version: 'FSRS-6',
          weights,
          desiredRetention: 0.9,
          maximumInterval: 36500,
          enableFuzz: false,
          enableShortTerm: true,
          learningSteps: [],
          relearningSteps: [],
          allowModelOverride: false,
        }),
      );

      let expectedMemory = null;
      const history = [];
      const q = Math.fround;
      const storedValue = (v, scale) => q(Math.round(q(q(v) * scale)) / scale);
      let lastAt = 0;
      for (let stepIdx = 0; stepIdx < ratings.length; stepIdx++) {
        const rating = ratings[stepIdx];
        const snap = study.startDeck(folder.id, 'cards');
        assert.equal(snap.item?.id, card.id);
        const preview = Object.fromEntries(snap.item.preview.map(entry => [entry.rating, entry.days]));
        assert.ok(preview[1] <= preview[2] && preview[2] <= preview[3] && preview[3] <= preview[4]);

        const elapsedDays = stepIdx === 0 ? 0 : refScheduler.chrono.difference(new Date(lastAt), new Date(now));
        const r = stepIdx === 0 ? 1 : fsrs6Float32ForgettingCurve(expectedMemory.stability, elapsedDays, weights[20]);
        expectedMemory = fsrs6Float32Step(weights, expectedMemory, elapsedDays, rating, true, r);
        assert.equal(expectedMemory.stability, Math.fround(expectedMemory.stability));
        assert.equal(expectedMemory.difficulty, Math.fround(expectedMemory.difficulty));
        assert.ok(expectedMemory.stability >= Math.fround(0.001) && expectedMemory.stability <= 36500);
        assert.ok(expectedMemory.difficulty >= 1 && expectedMemory.difficulty <= 10);

        const rowBefore = repo.query('SELECT state FROM review_cards WHERE node_id=?').get(card.id);
        const beforeState = JSON.parse(rowBefore.state);
        const refCard = refScheduler.review({
          card: {
            ...beforeState,
            dueAt: new Date(beforeState.dueAt),
            lastReviewAt: beforeState.lastReviewAt ? new Date(beforeState.lastReviewAt) : null,
          },
          grade: rating,
          now: new Date(now),
        }).card;

        study.grade({
          sessionId: snap.sessionId,
          token: snap.item.token,
          revision: snap.item.revision,
          rating,
        });
        study.stop('cards');

        const stored = JSON.parse(repo.query('SELECT state FROM review_cards WHERE node_id=?').get(card.id).state);
        history.unshift(expectedMemory);
        const prior = stepIdx === 0 ? null : beforeState;
        const retrievability = prior ? fsrs6Float32ForgettingCurve(prior.stability, elapsedDays, weights[20]) : 1;
        const raw = fsrs6Float32Step(weights, prior, elapsedDays, rating, true, retrievability);
        assert.equal(refCard.stability, raw.stability);
        assert.equal(refCard.difficulty, raw.difficulty);
        assert.equal(stored.stability, storedValue(raw.stability, 10000));
        assert.equal(stored.difficulty, storedValue(raw.difficulty, 1000));
        assert.equal(stored.scheduledDays, refCard.scheduledDays);
        const rawInterval = fsrs6Float32NextInterval(expectedMemory.stability, 0.9, weights[20]);
        assert.equal(rawInterval, Math.fround(rawInterval));
        assert.ok(rawInterval > 0);

        lastAt = now;
        const dueMs = repo.query('SELECT due_at FROM review_cards WHERE node_id=?').get(card.id).due_at;
        // 统一推至到期日早上 10:00（与初始学习时间同钟点），确保日历天与学习日天一致。
        now = Math.max(now + 86400000, dueMs + 6 * 3600000);
      }

      const curve = study.cardInfo({ id: card.id }).curveHistory;
      assert.equal(curve.length, ratings.length);
      assert.ok(curve.every(p => p.source === 'replay'));
      for (const [index, point] of curve.entries()) {
        assert.equal(point.stability, history[index].stability);
        assert.equal(point.difficulty, history[index].difficulty);
      }
      assert.equal(curve.at(-1).stability, Math.fround(weights[2]));
    }
  } finally {
    repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('再学习毕业 Easy 档复用模型基线并严格保持四档单调', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kn-fsrs6-relearn-easy-'));
  const repo = new Repository(dir);
  let now = new Date(Date.UTC(2026, 4, 10, 10, 0, 0)).getTime();
  try {
    const study = await StudyService.create(repo, () => now);
    const baseCfg = study.config();
    const settings = {
      ...baseCfg.settings,
      fsrsVersion: 'FSRS-6',
      enableShortTerm: true,
      learningSteps: ['1m', '10m'],
      relearningSteps: ['10m'],
      reviewFuzz: false,
      loadBalance: false,
      desiredRetention: 0.9,
      maximumInterval: 36500,
      dayStartHour: 4,
      leechThreshold: 0,
    };
    await study.saveConfig({ settings, shortcuts: baseCfg.shortcuts });
    const folder = repo.create({ kind: 'folder', title: '再学习Easy' }).node;
    await study.hierarchyChanged();
    const card = repo.create({ kind: 'cloze', parentId: folder.id, title: '遗忘毕业卡' }).node;
    repo.save({ id: card.id, revision: 0, content: '问题', answer: '答案' });
    study.register(card.id);
    study.setEnabled(card.id, true);

    const stepGrade = rating => {
      const snap = study.startDeck(folder.id, 'cards');
      assert.equal(snap.item?.id, card.id);
      const preview = Object.fromEntries(snap.item.preview.map(entry => [entry.rating, entry.days]));
      study.grade({ sessionId: snap.sessionId, token: snap.item.token, revision: snap.item.revision, rating });
      study.stop('cards');
      return preview;
    };

    // 毕业进入复习态，再评 Again 进入再学习态 (stage = 3)。
    stepGrade(4);
    const dueReview = repo.query('SELECT due_at FROM review_cards WHERE node_id=?').get(card.id).due_at;
    now = dueReview + 3600000;
    stepGrade(1);
    const relearningRow = repo.query('SELECT stage, due_at FROM review_cards WHERE node_id=?').get(card.id);
    assert.equal(relearningRow.stage, 3);
    now = relearningRow.due_at + 60000;

    // 处于再学习态时，预览与实际评 Easy 必须严格递增且与模型基线吻合。
    const snap = study.startDeck(folder.id, 'cards');
    assert.equal(snap.item?.id, card.id);
    const preview = Object.fromEntries(snap.item.preview.map(entry => [entry.rating, entry.days]));
    assert.ok(preview[4] >= preview[3] + 1, 'Easy 档必须严格大于 Good 档至少一天');
    study.grade({ sessionId: snap.sessionId, token: snap.item.token, revision: snap.item.revision, rating: 4 });
    study.stop('cards');
    const after = JSON.parse(repo.query('SELECT state FROM review_cards WHERE node_id=?').get(card.id).state);
    assert.equal(after.state, 2);
    assert.ok(after.finalIntervalDays >= 2);
    assert.equal(after.stability, Math.fround(after.stability));
    assert.equal(after.difficulty, Math.fround(after.difficulty));
  } finally {
    repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
