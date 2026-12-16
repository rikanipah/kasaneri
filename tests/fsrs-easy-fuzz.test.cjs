const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const { DefaultScheduler } = require('ts-fsrs');
const { migrateFSRS6Parameters } = require('ts-fsrs/models/fsrs-6');

test('FSRS-6 初学 Easy 抽日在 Good 毕业与继续分钟步时一致，保留引擎原始日数', async () => {
  const { outputFiles } = buildSync({
    entryPoints: ['src/study/deck-scheduler/fsrs-adapter.ts'],
    bundle: true, format: 'cjs', platform: 'node', write: false, loader: { '.md': 'text' },
  });
  const mod = {};
  new Function('module', 'require', outputFiles[0].text)(mod, require);
  const { calculateSingleGrade, previewCardGrades, defaultReviewIntervalDays } = mod.exports;
  const weights = migrateFSRS6Parameters([
    8.3, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666,
    0.796, 1.4835, 0.0614, 0.2629, 1.6483, 0.6014, 1.8729, 0, 0, 0.0658, 0.1542,
  ]);
  const now = new Date(2026, 0, 1, 12).getTime();
  for (const [reviewFuzz, maximumInterval, expected] of [[true, 365, 8], [false, 365, 9], [true, 2, 2]]) {
    for (const learningSteps of [['1m', '10m'], ['1m']]) {
      const settings = {
        fsrsVersion: 'FSRS-6', desiredRetention: 0.9, dayStartHour: 4, maximumInterval, reviewFuzz, loadBalance: false,
        enableShortTerm: true, learningSteps, relearningSteps: ['10m'], learningStepFuzz: false,
      };
      const scheduler = await DefaultScheduler({
        ...settings, version: settings.fsrsVersion, weights, enableFuzz: false, allowModelOverride: false,
      });
      for (const id of ['c1', 'c10', 'c14']) {
        const base = {
          node: { id }, reviewDeckId: 'd', algorithmVersion: 'ts-fsrs/6.0.0:FSRS-6',
          settings, profile: settings, scheduler, now, beforeLearningStep: 0,
          stateJson: JSON.stringify({ state: 0, dueAt: now }),
          reviewIntervalDays: (node, deck, raw, min, max, at, reps) =>
            defaultReviewIntervalDays(node.id, raw, min, max, reps, reviewFuzz),
        };
        const again = calculateSingleGrade({ ...base, rating: 1 }).scheduled;
        const next = { ...base, now: now + 60000, stateJson: again.serializedState };
        const [, , good, easy] = previewCardGrades(next);
        assert.deepEqual(calculateSingleGrade({ ...next, rating: 4 }).scheduled, easy.scheduled);
        const single = learningSteps.length === 1;
        if (single) assert.equal(good.scheduled.finalIntervalDays, Math.min(maximumInterval, reviewFuzz ? 7 : 8));
        else assert.equal(good.scheduled.dueAtMs - next.now, 600000);
        assert.equal(JSON.parse(easy.scheduled.serializedState).scheduledDays, Math.min(maximumInterval, single ? 9 : 8));
        assert.equal(easy.scheduled.finalIntervalDays, expected);
      }
    }
  }
});
