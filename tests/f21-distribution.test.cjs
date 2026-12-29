/** 核对统计分布的稀疏长尾、闭区间端点和抽样标记。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { resolve } = require('node:path');
const { buildSync } = require('esbuild');
const { outputFiles } = buildSync({
  stdin: {
    contents: [
      "export { MedianSink } from './src/study/analytics/stats-median';",
      "export { aggregateCardSnapshot } from './src/study/analytics/stats-card-snapshot';",
      "export { aggregateReviewFacts, createStatsWindows } from './src/study/analytics/stats-review-facts';",
      "export { percentileCutoff } from './src/ui/statistics/statistics-svg';",
      "export * from './src/ui/statistics/statistics-distributions';",
      "export { setLocale } from './src/core/i18n';",
    ].join('\n'),
    resolveDir: resolve(__dirname, '..'),
  },
  bundle: true, write: false, platform: 'node', format: 'cjs',
});
class Element {
  constructor(tag, text = '') { this.tag = tag; this.children = []; this.textContent = text; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  setAttribute(key, value) { this[key] = value; }
  addEventListener() {}
  all() { return [this, ...this.children.flatMap(node => node.all())]; }
  select(value) {
    const radio = this.all().find(n => n.tag === 'input' && n.value === value);
    radio.checked = true;
    radio.onchange();
  }
  bars() { return this.all().find(n => n.class === 'bars').children.length; }
  text() { return this.all().map(n => n.textContent).join(' '); }
}
const doc = {
  createElement: tag => new Element(tag),
  createElementNS: (_, tag) => new Element(tag),
  createTextNode: text => new Element('text', text),
};
const runtime = { exports: {} };
new Function('module', 'exports', 'require', 'document', outputFiles[0].text)(runtime, runtime.exports, require, doc);
const {
  MedianSink,
  aggregateCardSnapshot,
  aggregateReviewFacts,
  createStatsWindows,
  percentileCutoff,
  renderIntervalDistributionCard,
  renderDifficultyCard,
  renderRetrievabilityCard,
  setLocale,
} = runtime.exports;
setLocale('zh-CN');

test('中位数区分无数据、真零和超过二十万条的抽样', () => {
  const sink = new MedianSink();
  sink.add(NaN);
  assert.equal(sink.median(), null);
  for (let i = 0; i < 200000; i++) sink.add(0);
  assert.equal(sink.median(), 0);
  assert.equal(sink.sampled, false);
  sink.add(0);
  assert.equal(sink.sampled, true);
  const chart = renderDifficultyCard({ bins: { 0: sink.total }, median: sink.median(), total: sink.total, sampled: sink.sampled });
  assert.match(chart.text(), /抽样近似值：0%/);
});

test('百分位包含边界同值，切换完整坐标保留长尾与最高端点', () => {
  const bins = Object.freeze({ 0: 50, 5: 45, 999999999: 5 });
  assert.equal(percentileCutoff(bins, .5), 0);
  assert.equal(percentileCutoff(bins, .95), 5);
  assert.equal(percentileCutoff(bins, 1), 999999999);
  const chart = renderIntervalDistributionCard({ bins, total: 100, median: 2.5 }, '间隔', '', '中位数');
  assert.equal(chart.bars(), 2);
  assert.match(chart.text(), /范围外卡片\s+5/);
  chart.select('50');
  assert.equal(chart.bars(), 1);
  assert.match(chart.text(), /范围外卡片\s+50/);
  chart.select('all');
  assert.equal(chart.bars(), 2);
  assert.doesNotMatch(chart.text(), /范围外卡片/);
  assert.ok(chart.all().some(n => n.tag === 'text' && n.textContent.replace(/\D/g, '') === '999999999'));
  chart.select('95');
  assert.equal(chart.bars(), 2);
});

test('难度与可提取性纳入百分之百，保留零值和整五边界', () => {
  const bins = { 0: 1, 5: 4, 100: 5 };
  const difficulty = renderDifficultyCard({ bins, total: 10, median: null });
  assert.equal(difficulty.bars(), 3);
  assert.match(difficulty.text(), /—/);
  difficulty.select('50');
  assert.equal(difficulty.bars(), 2);
  const recall = renderRetrievabilityCard({ bins, total: 10, average: 52, estimatedKnown: 5 });
  assert.equal(recall.bars(), 3);
  recall.select('50');
  assert.equal(recall.bars(), 1);
});

test('07-03 独立单测卡快照与历史事实聚合：跨年四点日切、首秒回看与分桶口径互不耦合', () => {
  const cut = +Date.UTC(2026, 0, 1, 4);
  const now = cut + 3600000;
  const windows = createStatsWindows(now, 4, 'all', 0);
  assert.equal(windows.studyToday, '2026-01-01');

  // 1) 卡快照独立聚合：新卡、成熟卡、暂停、搁置、积压与缺失快轨统计
  const cards = aggregateCardSnapshot(
    [
      { id: 'c1', createdAt: cut - 1000, enabled: 1, stage: 0, dueAt: cut, buriedUntil: 0, dayLearning: 0, scheduledDays: 0, stability: null, difficulty: null, lastReviewAt: null, reviewDeckId: null, algorithm_version: 'ts-fsrs/6.0.0:FSRS-6', stabilityFast: null, finalIntervalDays: null, stateDueAt: null },
      { id: 'c2', createdAt: cut, enabled: 1, stage: 2, dueAt: cut - 3600000, buriedUntil: 0, dayLearning: 0, scheduledDays: 30, stability: 30, difficulty: 5.5, lastReviewAt: cut - 86400000, reviewDeckId: 'review-deck:d1', algorithm_version: 'ts-fsrs/6.0.0:FSRS-6', stabilityFast: null, finalIntervalDays: 30, stateDueAt: null },
      { id: 'c3', createdAt: cut, enabled: 0, stage: 2, dueAt: cut + 86400000, buriedUntil: 0, dayLearning: 0, scheduledDays: 10, stability: 10, difficulty: 4, lastReviewAt: cut - 86400000, reviewDeckId: 'review-deck:d1', algorithm_version: 'unknown', stabilityFast: null, finalIntervalDays: 10, stateDueAt: null },
      { id: 'c4', createdAt: cut, enabled: 1, stage: 2, dueAt: cut, buriedUntil: now + 60000, dayLearning: 0, scheduledDays: 5, stability: 5, difficulty: 3, lastReviewAt: null, reviewDeckId: null, algorithm_version: 'ts-fsrs/6.0.0:FSRS-6', stabilityFast: null, finalIntervalDays: 5, stateDueAt: null },
    ],
    {
      now,
      hour: 4,
      todayStart: windows.todayStart,
      resolveFsrsVersion: () => 'FSRS-6',
      forgettingCurve: () => 0.9,
    },
  );
  assert.equal(cards.cardCounts.excludingInactive.newCards, 1);
  assert.equal(cards.cardCounts.excludingInactive.mature, 1);
  assert.equal(cards.cardCounts.excludingInactive.suspended, 1);
  assert.equal(cards.cardCounts.excludingInactive.buried, 1);
  assert.equal(cards.cardCounts.includingInactive.total, 4);
  assert.equal(cards.futureDue.haveBacklog, true);
  assert.equal(cards.futureDue.days['-1'], 1);
  assert.equal(cards.futureDue.days['0'], undefined, '今日搁置卡不计入未来到期');
  assert.equal(cards.retrievability.total, 1);
  assert.equal(cards.retrievability.unavailable, 1);
  assert.equal(cards.retrievability.average, 90);

  // 2) 历史复习事实独立聚合：四点首秒仅在复习量/耗时图归前一日，日历与今日详情仍归当日
  const bucketAtCut = Math.floor(cut / 900000);
  const bucketYesterday = Math.floor((cut - 3600000) / 900000);
  const history = aggregateReviewFacts(
    [
      { bucket: bucketAtCut, firstSecond: 1, rating: 3, stage: 2, ivlBand: 2, cnt: 2, durMs: 4000, missingTime: 0 },
      { bucket: bucketYesterday, firstSecond: 0, rating: 1, stage: 2, ivlBand: 1, cnt: 1, durMs: 0, missingTime: 1 },
    ],
    windows,
  );
  assert.deepEqual(history.calendar, { '2025-12-31': 1, '2026-01-01': 2 });
  assert.equal(history.todayDetail.answerCount, 2);
  assert.equal(history.todayDetail.matureCorrect, 2);
  assert.equal(history.reviews.count['-1'].mature, 2, '日切首秒在复习量图中归前一日');
  assert.equal(history.reviews.count['-1'].young, 1);
  assert.equal(history.reviews.time['-1'].missingTime, true);
  assert.equal(history.trueRetention.today.maturePassed, 2);
  assert.equal(history.trueRetention.yesterday.youngFailed, 1);
  assert.equal(history.answerButtons.allTime.durationMs.young, null, '缺失耗时须将分组耗时置为 null');
  assert.equal(history.studiedDays, 2);
});
