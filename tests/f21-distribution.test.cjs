/** 核对统计分布的稀疏长尾、闭区间端点和抽样标记。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { resolve } = require('node:path');
const { buildSync } = require('esbuild');
const { outputFiles } = buildSync({
  stdin: {
    contents: [
      "export { MedianSink } from './src/study/analytics/stats-median';",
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
const { MedianSink, percentileCutoff, renderIntervalDistributionCard, renderDifficultyCard, renderRetrievabilityCard, setLocale } = runtime.exports;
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
