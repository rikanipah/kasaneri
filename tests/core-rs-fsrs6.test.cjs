const assert = require('node:assert/strict');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const {
  DEFAULT_SETTINGS,
  computeMinimumRecommendedRetention,
  constrainedFuzzBounds,
  fsrs6Float32ForgettingCurve,
  fsrs6Float32NextInterval,
  fsrs6Float32Step,
  getRustCore,
  isRustCoreLoaded,
  normalizeSettings,
  optimizeParameters,
  retentionReport,
  rustCoreVersion,
  stableRandom,
} = require('../dist/storage-test.cjs');

const FSRS6_DEFAULTS = [
  0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666, 0.796, 1.4835, 0.0614, 0.2629, 1.6483,
  0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542,
];

test('Stage 2a: PC 桌面端已加载原生 Rust 核心 core-rs N-API', () => {
  assert.equal(isRustCoreLoaded(), true);
  assert.equal(rustCoreVersion(), '0.1.0');
  const core = getRustCore();
  assert.ok(core);
  assert.throws(() => core.fsrs6Step(Array(34).fill(0.1), null, 0, 3, true, null), /FSRS-6/);
});

test('Stage 2a: FSRS-6 单精度步进、遗忘曲线、间隔抖动与 CMRR 全走 Rust 核心', () => {
  const s1 = fsrs6Float32Step(FSRS6_DEFAULTS, null, 0, 3, true);
  assert.ok(Math.abs(s1.stability - 2.3065) < 1e-4);
  assert.ok(s1.difficulty >= 1 && s1.difficulty <= 10);

  const s2 = fsrs6Float32Step(FSRS6_DEFAULTS, s1, 3, 3, true);
  assert.ok(s2.stability > s1.stability);

  const r = fsrs6Float32ForgettingCurve(s2.stability, 5, FSRS6_DEFAULTS[20]);
  assert.ok(r > 0 && r < 1);
  const ivl = fsrs6Float32NextInterval(s2.stability, 0.9, FSRS6_DEFAULTS[20]);
  assert.ok(ivl > 0);

  const [low, high] = constrainedFuzzBounds(10, 1, 36500);
  assert.ok(low < 10 && high > 10);
  const rnd = stableRandom('card-中文-1|3|10');
  assert.equal(rnd, stableRandom('card-中文-1|3|10'));
  assert.ok(rnd >= 0 && rnd < 1);

  const cmrr = computeMinimumRecommendedRetention(FSRS6_DEFAULTS, { maximumInterval: 36500, horizonDays: 365 });
  assert.equal(cmrr.curve.length, 28);
  assert.ok(cmrr.recommendedRetention >= 0.7 && cmrr.recommendedRetention <= 0.97);
});

test('Stage 2a: Rust core-rs 端到端完成 FSRS-6 参数优化与留存度测算', async t => {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.exec(`
    CREATE TABLE nodes(id TEXT PRIMARY KEY,kind TEXT,deleted_at INTEGER);
    CREATE TABLE review_cards(node_id TEXT PRIMARY KEY,review_deck_id TEXT);
    CREATE TABLE review_decks(id TEXT PRIMARY KEY,deleted_at INTEGER);
    CREATE TABLE review_log(event_id TEXT PRIMARY KEY,node_id TEXT,reviewed_at INTEGER,rating INTEGER,before_state TEXT,after_state TEXT,details TEXT,undone_at INTEGER);
    INSERT INTO review_decks VALUES ('d',NULL);
  `);
  const add = sql.prepare("INSERT INTO review_log VALUES(?,?,?,?,?,'{}',?,NULL)");
  let seq = 0;
  for (let i = 1; i <= 80; i++) {
    const id = `rust-card-${i}`;
    sql.prepare("INSERT INTO nodes VALUES(?,'cloze',NULL)").run(id);
    sql.prepare("INSERT INTO review_cards VALUES(?,'d')").run(id);
    for (let j = 0; j < 7; j++) {
      const at = 1700000000000 + i * 5000 + (j * j + j) * 86400000;
      add.run(
        `ev-${++seq}`,
        id,
        at,
        (i + j * 3) % 13 === 0 ? 1 : 3,
        JSON.stringify({ state: j ? 2 : 0, lastReviewAt: j ? new Date(at - 2 * 86400000).toISOString() : null }),
        JSON.stringify({ durationMs: 1200 }),
      );
    }
  }
  const repo = { query: s => sql.prepare(s) };
  const profile = normalizeSettings({ ...DEFAULT_SETTINGS, fsrsVersion: 'FSRS-6' });
  const opt = await optimizeParameters(repo, {
    folderId: null,
    modelVersion: 'FSRS-6',
    enableShortTerm: true,
    currentWeights: null,
    evaluate: true,
    comparisonProfile: profile,
    nextDayStartsAt: 4,
    timezone: 'Asia/Shanghai',
  });
  assert.equal(opt.weights.length, 21);
  assert.ok(opt.weights.every(Number.isFinite));
  assert.ok(opt.evaluation && Number.isFinite(opt.evaluation.logLoss));
  assert.equal(opt.comparison.status, 'compared');
  assert.equal(opt.assessment.healthChecked, true);

  const report = retentionReport(repo, { now: 1708000000000 });
  assert.ok(report.overall.total > 0);
  assert.equal(report.periods.length, 5);
});
