const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { openLibraryV48, StudyService, stableRandom } = require('../dist/storage-test.cjs');
const seedHistory = require('./seed-review-history.cjs');

const weights = [
  0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666,
  0.796, 1.4835, 0.0614, 0.2629, 1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542,
];
const at = (offset, hour = 4) => new Date(Date.UTC(2026, 3, 30 + offset, hour)).getTime();

// 复习 Hard 理想日约为 6.6，取整 7。小数开窗最高 8，前次 9 不再构成下限。
const over = [9, 3.3047533988952633, 7, 5, 8];
for (const [name, options, samples] of [
  ['前次间隔与短窗口', {}, [
    over,
    [8, 3.471651172637939, 7, 8, 10],
    [5, 4.1805518627166744, 7, 6, 8],
    [4, 4.515152072906494, 7, 5, 8],
    [1, 2.7332499599456788, 3, 2, 5],
    [1, 2.8338504219055176, 4, 2, 5],
  ]],
  ['目标保持率 0.95', { desiredRetention: 0.95 }, [[9, 12.2324506550699, 7, 5, 8]]],
  ['上限 8 天', { maximumInterval: 8 }, [over]],
  ['关闭随机', { reviewFuzz: false }, [[9, over[1], 7, 9, 9]]],
  ['负载均衡沿用原窗口', { loadBalance: true }, [[9, over[1], 7, 9, 11]]],
]) {
  test('FSRS-6 Hard 抽日前次约束 · ' + name, async () => {
    const root = mkdtempSync(join(tmpdir(), 'kn-hard-window-'));
    let db;
    try {
      const now = at(0, 12);
      db = (await openLibraryV48(join(root, 'library'), join(root, 'backup'), now)).repository;
      const service = await StudyService.create(db, () => now);
      const config = service.config();
      const settings = {
        ...config.settings, fsrsVersion: 'FSRS-6', fsrsWeights: weights, dayStartHour: 4,
        desiredRetention: 0.9, maximumInterval: 365, enableShortTerm: true,
        learningSteps: ['1m', '10m'], relearningSteps: ['10m'], learningStepFuzz: false,
        reviewFuzz: true, loadBalance: false, easyDays: [1, 1, 1, 1, 1, 1, 1], ...options,
      };
      await service.saveConfig({ ...config, settings });
      const parentId = db.create({ kind: 'folder', title: 'Hard' }).node.id;
      await service.hierarchyChanged();
      const read = id => db.query('SELECT state,due_at FROM review_cards WHERE node_id=?').get(id);
      for (const [previous, stability, algorithm, low, high] of samples) {
        const id = db.create({ kind: 'cloze', parentId, title: 'Q', content: 'Q', answer: 'A' }).node.id;
        service.register(id);
        service.setEnabled(id, true);
        const state = {
          ...JSON.parse(read(id).state), state: 2, scheduleStatus: 'review', difficulty: 9,
          reps: 1, lapses: 0, stability, scheduledDays: previous, finalIntervalDays: previous,
          lastReviewAt: new Date(at(-previous, 12)), dueAt: new Date(at(0)), learningStep: 0,
        };
        db.query('UPDATE review_cards SET state=?,stage=2,day_learning=0,due_at=? WHERE node_id=?')
          .run(JSON.stringify(state), at(0), id);
        seedHistory(db, id, state);
        service.invalidate();
        const { item, sessionId } = service.startDeck(parentId, 'cards');
        assert.equal(item.id, id);
        const [hard, good, easy] = [2, 3, 4].map(r => item.preview.find(p => p.rating === r));
        assert.ok(hard.days >= low && hard.days <= high, '前次 ' + previous + ' 天，实际 ' + hard.days);
        if (!settings.loadBalance) {
          assert.equal(hard.days, low + Math.floor(stableRandom(id + '|2') * (high - low + 1)));
        }
        assert.ok(good.days >= Math.min(settings.maximumInterval, hard.days + 1));
        assert.ok(easy.days >= Math.min(settings.maximumInterval, good.days + 1));
        service.grade({ sessionId, token: item.token, revision: item.revision, rating: 2 });
        service.stop('cards');
        const row = read(id), after = JSON.parse(row.state);
        assert.equal(row.due_at, hard.dueAt);
        assert.equal(row.due_at, at(hard.days));
        assert.equal(after.finalIntervalDays, hard.days);
        assert.equal(after.scheduledDays, algorithm);
        assert.equal(after.algorithmIntervalDays, algorithm);
        assert.equal(after.algorithmRoundedDays, algorithm);
        assert.equal(Date.parse(after.algorithmDueAt), at(algorithm));
      }
    } finally {
      db?.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });
}

test('FSRS-6 同一卡号下 Good 与 Easy 也按小数开窗，保留引擎整数日', async () => {
  const { outputFiles } = require('esbuild').buildSync({
    entryPoints: ['src/study/deck-scheduler/fsrs-adapter.ts'],
    bundle: true, format: 'cjs', platform: 'node', write: false, loader: { '.md': 'text' },
  });
  const mod = {};
  new Function('module', 'require', outputFiles[0].text)(mod, require);
  const { previewCardGrades, calculateSingleGrade, defaultReviewIntervalDays } = mod.exports;
  const { DefaultScheduler } = require('ts-fsrs');
  const { migrateFSRS6Parameters } = require('ts-fsrs/models/fsrs-6');
  // c4 的 Good 从 4 天降到 3 天，c3 的 Easy 从 15 天升到 16 天。
  for (const [id, previous, stability, expected, algorithm, maximumInterval = 365, desiredRetention = 0.9, variant = false] of [
    ['c4', 1, 3.398851103782654, [2, 3, 4], [3, 5, 6], 365, 0.9, true],
    // 取整日已为跨档或上限调整，实际抽日仍从评分后的稳定度出发。
    ['c0', 1, 2.8338504219055176, [3, 4, 5], [4, 5, 6]],
    ['c0', 5, 4.1805518627166744, [3, 4, 5], [3, 4, 5], 365, 0.95],
    ['c4', 9, 3.3047533988952633, [5, 6, 8], [7, 8, 8], 8],
    ['c0', 9, 6.535853242874145, [6, 8, 8], [7, 8, 8], 8, 0.9, true],
    ['c3', 6, 4.665052509307861, [9, 12, 16], [7, 9, 13]],
  ]) {
    const fsrsWeights = weights.slice();
    if (variant) fsrsWeights[15] = 0.01;
    const settings = {
      fsrsVersion: 'FSRS-6', fsrsWeights, desiredRetention, maximumInterval, dayStartHour: 4,
      enableShortTerm: true, learningSteps: ['1m', '10m'], relearningSteps: ['10m'],
      loadBalance: false, reviewFuzz: true, learningStepFuzz: false,
    };
    const scheduler = await DefaultScheduler({
      ...settings, version: 'FSRS-6', weights: migrateFSRS6Parameters(fsrsWeights),
      enableFuzz: false, allowModelOverride: false,
    });
    const base = {
      node: { id }, reviewDeckId: 'd', algorithmVersion: 'ts-fsrs/6.0.0:FSRS-6',
      settings, profile: settings, scheduler, now: at(0, 12), beforeLearningStep: 0,
      stateJson: JSON.stringify({
        state: 2, scheduleStatus: 'review', cardId: 1, difficulty: 9, reps: 1, lapses: 0,
        stability, scheduledDays: previous, lastReviewAt: at(-previous, 12), dueAt: at(0), learningStep: 0,
      }),
      reviewIntervalDays: (node, deck, raw, min, max, now, reps) =>
        defaultReviewIntervalDays(node.id, raw, min, max, reps, true),
    };
    const grades = previewCardGrades(base).slice(1).map(p => p.scheduled);
    assert.deepEqual(grades.map(g => g.finalIntervalDays), expected);
    for (const [i, g] of grades.entries()) {
      assert.deepEqual(calculateSingleGrade({ ...base, rating: i + 2 }).scheduled, g);
      assert.equal(JSON.parse(g.serializedState).scheduledDays, algorithm[i]);
    }
  }
});
