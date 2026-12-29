const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { buildSync } = require('esbuild');
const { DefaultScheduler } = require('ts-fsrs');
const { migrateFSRS6Parameters } = require('ts-fsrs/models/fsrs-6');
const { openLibraryV48, StudyService, stableRandom } = require('../dist/storage-test.cjs');

const profile = {
  fsrsVersion: 'FSRS-6', desiredRetention: 0.9, dayStartHour: 4, maximumInterval: 365,
  fsrsWeights: [
    0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666,
    0.796, 1.4835, 0.0614, 0.2629, 1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542,
  ],
  enableShortTerm: true, learningSteps: ['1m', '10m'], relearningSteps: ['10m'],
  learningStepFuzz: false, reviewFuzz: true, loadBalance: false, easyDays: [1, 1, 1, 1, 1, 1, 1],
  rescheduleOnChange: false, leechThreshold: 0,
};
const noon = day => new Date(Date.UTC(2026, 0, day, 12)).getTime();
const due = day => new Date(Date.UTC(2026, 0, day, 4)).getTime();

test('FSRS-6 独立抽日按小数开窗，前档实际日传递到下一档下限，算法日保持不变', async () => {
  const { outputFiles } = buildSync({
    entryPoints: ['src/study/deck-scheduler/fsrs-adapter.ts'],
    bundle: true, format: 'cjs', platform: 'node', write: false, loader: { '.md': 'text' },
  });
  const mod = {};
  new Function('module', 'require', outputFiles[0].text)(mod, require);
  const { previewCardGrades, calculateSingleGrade, defaultReviewIntervalDays } = mod.exports;
  // 固定节点种子。第一例 Hard 6.6 引起后两档前移，第二例 Good 19.49 抬升 Easy 下限。
  for (const [id, stability, algorithm, actual, minima] of [
    ['c2', 6.589367521889507, [7, 8, 9], [6, 8, 10], [2, 7, 9]],
    ['c4', 16.55043365478516, [17, 19, 20], [14, 17, 18], [2, 15, 18]],
  ]) {
    const weights = profile.fsrsWeights.slice();
    weights[15] = 0.01;
    if (id === 'c4') {
      weights[8] = 3;
      weights[16] = 1.1;
    }
    const settings = { ...profile, fsrsWeights: weights };
    const scheduler = await DefaultScheduler({
      ...settings, version: 'FSRS-6', weights: migrateFSRS6Parameters(weights),
      enableFuzz: false, allowModelOverride: false,
    });
    const trace = [];
    const base = {
      node: { id }, reviewDeckId: 'd', algorithmVersion: 'ts-fsrs/6.0.0:FSRS-6',
      settings, profile: settings, scheduler, now: noon(2), beforeLearningStep: 0,
      stateJson: JSON.stringify({
        state: 2, scheduleStatus: 'review', cardId: 1, difficulty: 9, reps: 1, lapses: 0,
        stability, scheduledDays: 1, lastReviewAt: noon(1), dueAt: due(2), learningStep: 0,
      }),
      reviewIntervalDays(node, deck, raw, min, max, at, reps) {
        trace.push({ raw, min });
        return defaultReviewIntervalDays(node.id, raw, min, max, reps, true);
      },
    };
    const preview = previewCardGrades(base).slice(1).map(p => p.scheduled);
    assert.deepEqual(preview.map(p => p.finalIntervalDays), actual);
    assert.deepEqual(trace.map(t => t.min), minima);
    assert.ok(Math.abs(id === 'c2' ? trace[0].raw - 6.6 : trace[1].raw - 19.49) < 1e-5);
    for (const [i, p] of preview.entries()) {
      assert.deepEqual(calculateSingleGrade({ ...base, rating: i + 2 }).scheduled, p);
      if (i) assert.ok(p.finalIntervalDays > preview[i - 1].finalIntervalDays);
      const state = JSON.parse(p.serializedState);
      assert.equal(state.scheduledDays, algorithm[i]);
      assert.equal(state.algorithmIntervalDays, algorithm[i]);
      assert.equal(state.algorithmRoundedDays, algorithm[i]);
      assert.equal(Date.parse(state.algorithmDueAt), due(2 + algorithm[i]));
    }
  }
});

// 初评 Easy，15 个学习日后正常复习，再把保持率从 0.90 改为 0.95。
// 窗口使用固定参照值，不调用被测开窗函数推算期望。
for (const [rating, initial, revised] of [
  [2, [36, 33, 40], [15, 12, 17]],
  [3, [55, 50, 60], [22, 19, 25]],
  [4, [96, 89, 102], [38, 35, 42]],
]) {
  test('FSRS-6 独立抽日评分、改期预览与实写一致 · ' + rating, async () => {
    const root = mkdtempSync(join(tmpdir(), 'kn-decimal-'));
    let db;
    try {
      let now = noon(1);
      db = (await openLibraryV48(join(root, 'library'), join(root, 'backup'), now)).repository;
      const service = await StudyService.create(db, () => now);
      const config = service.config();
      await service.saveConfig({ ...config, settings: { ...config.settings, ...profile } });
      const parentId = db.create({ kind: 'folder', title: 'FSRS' }).node.id;
      await service.hierarchyChanged();
      const id = db.create({ kind: 'cloze', parentId, title: 'Q', content: 'Q', answer: 'A' }).node.id;
      service.register(id);
      service.setEnabled(id, true);
      const read = () => db.query('SELECT due_at,state FROM review_cards WHERE node_id=?').get(id);
      const grade = value => {
        const { sessionId, item } = service.startDeck(parentId, 'cards');
        assert.equal(item.id, id);
        service.grade({ sessionId, token: item.token, revision: item.revision, rating: value });
        service.stop('cards');
        assert.equal(read().due_at, item.preview.find(p => p.rating === value).dueAt);
      };
      const verify = ([algorithm, low, high]) => {
        const row = read(), state = JSON.parse(row.state);
        const expected = low + Math.floor(stableRandom(id + '|2') * (high - low + 1));
        assert.equal(state.reps, 2);
        assert.equal(state.scheduledDays, initial[0]);
        assert.equal(state.algorithmIntervalDays, algorithm);
        assert.equal(state.algorithmRoundedDays, algorithm);
        assert.equal(Date.parse(state.algorithmDueAt), due(16 + algorithm));
        assert.equal(state.finalIntervalDays, expected);
        assert.equal(row.due_at, due(16 + expected));
        assert.equal(Date.parse(state.dueAt), row.due_at);
        return state;
      };
      grade(4);
      now = noon(16);
      grade(rating);
      const before = verify(initial);
      const current = service.config();
      const { token, summary } = await service.previewConfig({
        ...current, settings: { ...current.settings, desiredRetention: 0.95, rescheduleOnChange: true },
      });
      assert.equal(summary.total.earlier, 1);
      assert.deepEqual(JSON.parse(read().state), before);
      await service.confirmConfig(token);
      const after = verify(revised);
      for (const key of ['stability', 'difficulty', 'lastReviewAt', 'reps', 'lapses', 'scheduledDays']) {
        assert.equal(after[key], before[key]);
      }
      assert.equal(service.rescheduleCards(null), 0);
    } finally {
      db?.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });
}
