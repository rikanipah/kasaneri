const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const { DefaultScheduler } = require('ts-fsrs');

const { outputFiles } = buildSync({
  entryPoints: ['src/study/deck-scheduler/fsrs-adapter.ts'],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  write: false,
  loader: { '.md': 'text' },
});
const mod = {};
new Function('module', 'require', outputFiles[0].text)(mod, require);
const { previewCardGrades, calculateSingleGrade, defaultReviewIntervalDays } = mod.exports;

async function graduate(id, stability, options = {}) {
  const settings = {
    fsrsVersion: 'FSRS-6',
    desiredRetention: 0.9,
    dayStartHour: 4,
    maximumInterval: options.maximumInterval ?? 36500,
    reviewFuzz: options.reviewFuzz ?? true,
    loadBalance: options.loadBalance ?? false,
    enableShortTerm: true,
    learningSteps: ['1m', '10m'],
    relearningSteps: ['10m'],
    learningStepFuzz: false,
  };
  const weights = [
    0.212,
    1.2931,
    2.3065,
    8.2956,
    6.4133,
    0.8334,
    3.0194,
    0.001,
    1.8722,
    0.1666,
    0.796,
    1.4835,
    0.0614,
    0.2629,
    1.6483,
    0.6014,
    1.8729,
    options.shortTermWeight ?? 0.5425,
    0.0912,
    0.0658,
    0.1542,
  ];
  const scheduler = await DefaultScheduler({
    ...settings,
    version: settings.fsrsVersion,
    weights,
    enableFuzz: false,
    allowModelOverride: false,
  });
  const now = new Date(2026, 0, 2, 12).getTime();
  const card = {
    cardId: id,
    state: 3,
    stability,
    difficulty: 7.027,
    reps: 3,
    lapses: 1,
    dueAt: now,
    lastReviewAt: now - 600000,
    learningStep: 0,
  };
  const request = {
    node: { id },
    reviewDeckId: 'd',
    algorithmVersion: 'ts-fsrs/6.0.0:FSRS-6',
    stateJson: JSON.stringify(card),
    beforeLearningStep: 0,
    now,
    settings,
    profile: settings,
    scheduler,
    reviewIntervalDays: (node, deck, raw, min, max, at, reps) =>
      defaultReviewIntervalDays(node.id, raw, min, max, reps, settings.reviewFuzz),
  };
  const preview = previewCardGrades(request);
  for (const rating of [1, 2, 3, 4]) {
    assert.deepEqual(calculateSingleGrade({ ...request, rating }).scheduled, preview[rating - 1].scheduled);
  }
  const [again, hard, good, easy] = preview.map(value => value.scheduled);
  assert.deepEqual([again.dueAtMs - now, hard.dueAtMs - now], [600000, 900000]);
  assert.equal(easy.reps, 4);
  assert.equal(easy.lapses, 1);
  return [good.finalIntervalDays, easy.finalIntervalDays, JSON.parse(easy.serializedState).scheduledDays];
}

test('重学毕业的 Easy 按未取整 Good 估计下限，预览和单次评价保留各自算法日', async () => {
  assert.deepEqual(await graduate('card-828', 4.5592), [5, 6, 7]);
  assert.deepEqual(await graduate('card-102', 5.1671), [5, 9, 8]);
});

test('重学毕业的 Easy 保留自定义短期权重下的档位顺序和间隔上限', async () => {
  assert.deepEqual(await graduate('card-4', 4.5592, { shortTermWeight: 0 }), [4, 5, 6]);
  assert.deepEqual(await graduate('card-102', 5.1671, { maximumInterval: 5 }), [5, 5, 5]);
});

test('重学毕业的 Easy 在抖动关闭或负载均衡接管时只使用可见 Good 下限', async () => {
  assert.deepEqual(await graduate('card-828', 4.5592, { reviewFuzz: false }), [5, 7, 7]);
  assert.deepEqual(await graduate('card-102', 5.1671, { loadBalance: true }), [5, 8, 8]);
});
