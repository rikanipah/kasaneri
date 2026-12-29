const { test } = require('node:test');
const assert = require('node:assert/strict');
const root = require('node:path').resolve(__dirname, '..');
const { build } = require(require.resolve('esbuild', { paths: [root] }));
async function load() {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: root, contents: [
        "export { renderReviewSettings } from './src/features/review-settings/index.ts'",
        "export { setLocale } from './src/core/i18n.ts'",
        "export { DEFAULT_SETTINGS } from './src/core/settings.ts'",
        "export { lockBatchSettings } from './src/ui/preferences/collect-settings.ts'",
      ].join('\n'),
    },
    platform: 'node', format: 'cjs', write: false, bundle: true,
  });
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}
class Element {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.style = {};
    this.dataset = {};
    this.classList = { add() {}, remove() {} };
    this.isConnected = true;
  }
  append(...items) { this.children.push(...items); }
  replaceChildren(...items) { this.children = items; }
  setAttribute(k, v) { this[k] = v; }
  all() { return [this, ...this.children.flatMap(n => n instanceof Element ? n.all() : [])]; }
  get textContent() { return this.children.map(c => c.textContent ?? c).join(' '); }
  set textContent(value) { this.children = [String(value)]; }
}
const empty = { historyGap: 0, missingFast: 0, invalidState: 0, modelError: 0 };
function rows(total) {
  return [{ retention: 0.90, total, peak: total/30, daily: Array(30).fill(total/30) }];
}
const mixed = {
  days: 30, dayStartHour: 4, cards: 7, simulated: 3, historyCount: 55, results: rows(90),
  skipped: { historyGap: 1, missingFast: 1, invalidState: 1, modelError: 1 },
  models: [
    { version: 'FSRS-6', cards: 3, simulated: 2, historyCount: 55, results: rows(60),
      sampling: {deck: 1, model: 1, good: 0}, skipped: {...empty, historyGap: 1} },
    { version: 'FSRS-7', cards: 4, simulated: 1, historyCount: 0, results: rows(30),
      sampling: {deck: 0, model: 0, good: 1}, skipped: {...empty, missingFast: 1, invalidState: 1, modelError: 1} },
  ],
};
test('F08 实际设置按钮区分历史与估算、全局与牌组、模型与样本来源，不改草稿', async t => {
  const { setLocale, DEFAULT_SETTINGS, renderReviewSettings } = await load();
  const before = [global.document, global.window];
  t.after(() => { [global.document, global.window] = before; });
  global.document = { createElement: tag => new Element(tag) };
  const calls = [];
  let reply;
  global.window = { reading: { request: async (action, input) => {
    calls.push({ action, input });
    return reply();
  } } };
  for (const [locale, folderId, inherit] of [['zh-CN', null, false], ['zh-CN', 'deck', true], ['en', 'custom', false]]) {
    setLocale(locale);
    const en = locale === 'en';
    const profile = structuredClone(DEFAULT_SETTINGS);
    const state = { result: null, note: 'keep', busy: false, pendingWeights: null };
    const deck = folderId ? { folderId, effective: profile, inherited: DEFAULT_SETTINGS } : null;
    const host = new Element('main');
    renderReviewSettings(state, { profile, deck, inherit, container: () => host, section: () => host,
      field() {}, limitField() {}, hint() {}, breakInherit: assert.fail, collect: assert.fail, rerender: assert.fail });
    const original = structuredClone({ profile, state, deck });
    const button = host.all().find(n => n.tag === 'button' && n.textContent === (en ? 'Simulate review workload' : '模拟复习工作量'));
    const panel = host.children.find(n => n.children?.includes(button));
    const status = panel.all().find(n => n.role === 'status');
    assert.match(panel.textContent, en ? /Experimental estimate/ : /实验性估算/);
    assert.match(panel.textContent, en ? /subdecks/ : folderId ? /本牌组及子牌组/ : /全部牌组/);
    reply = () => mixed;
    await Promise.all([button.onclick(), button.onclick()]);
    assert.deepEqual(calls.splice(0), [{ action: 'simulateWorkload', input: { folderId } }]);
    assert.equal(status.all().filter(n=>n.tag==='td').length,30);
    assert.equal(status.all().filter(n=>n.tag==='span' && n.style.height==='42px').length,30);
    assert.match(status.textContent, /FSRS-6.*2\/3.*2\.0/);
    assert.doesNotMatch(status.textContent, /FSRS-7/);
    assert.doesNotMatch(status.textContent, en ? /Missing fast track/ : /缺少快轨/);
    assert.match(status.textContent, en ? /Incomplete history/ : /历史不完整/);
    assert.doesNotMatch(status.textContent, en ? /assumed Good without history 1/ : /无样本按“良好”估算 1 张/);
    if (en) assert.doesNotMatch(panel.textContent, /\p{Script=Han}/u);
    reply = () => ({ ...mixed, simulated: 0, results: [], models: [{ ...mixed.models[1], simulated: 0, results: [] }] });
    await button.onclick();
    assert.doesNotMatch(status.textContent, /FSRS-6|90%|NaN/);
    assert.match(status.textContent, en ? /unavailable/ : /不可用/);
    reply = () => { throw Error('failed'); };
    await button.onclick();
    assert.match(status.textContent, /failed/);
    assert.doesNotMatch(status.textContent, /FSRS-7/);
    assert.equal(button.disabled, false);
    reply = () => mixed;
    const pending = button.onclick();
    panel.isConnected = false;
    await pending;
    assert.doesNotMatch(status.textContent, /FSRS-6/);
    assert.deepEqual({ profile, state, deck }, original);
    assert.ok(calls.splice(0).every(c => c.action === 'simulateWorkload'));
  }
});

test('F08 单配置最低建议留存率独立于历史和工作量，拒绝无效结果，失败可重试', async t => {
  const { setLocale, DEFAULT_SETTINGS, renderReviewSettings } = await load();
  const before = [global.document, global.window];
  t.after(() => { [global.document, global.window] = before; });
  global.document = { createElement: tag => new Element(tag) };
  let reply;
  const calls = [];
  global.window = { reading: { request: async (action, input) => {
    calls.push({ action, input });
    return reply();
  } } };
  for (const [locale, folderId, version, source] of [
    ['zh-CN', null, 'FSRS-6', 'default'],
    ['zh-CN', 'inherited', 'FSRS-6', 'default'],
    ['en', 'custom', 'FSRS-6', 'custom'],
  ]) {
    const en = locale === 'en';
    setLocale(locale);
    const state = { result: null, note: 'history', busy: false, pendingWeights: null };
    const host = new Element('main');
    const profile = { ...structuredClone(DEFAULT_SETTINGS), fsrsVersion: 'FSRS-6' };
    const deck = folderId ? { folderId, effective: profile, inherited: DEFAULT_SETTINGS } : null;
    renderReviewSettings(state, { deck, profile, inherit: folderId === 'inherited', container: () => host, section: () => host,
      field() {}, limitField() {}, hint() {}, breakInherit: assert.fail, collect: assert.fail, rerender: assert.fail });
    const initial = structuredClone({ deck, state, profile });
    const button = host.all().find(n => n.tag === 'button' &&
      n.textContent === (en ? 'Estimate minimum recommended retention' : '估算最低建议留存率'));
    const panel = host.children.find(n => n.children?.includes(button));
    const status = panel.all().find(n => n.role === 'status');
    const report = { version, source, recommendedRetention: 0.86, minWorkloadIndex: 1.23456, horizonDays: 365, samples: 100 };
    reply = () => report;
    await Promise.all([button.onclick(), button.onclick()]);
    assert.deepEqual(calls.splice(0), [{ action: 'minimumRetention', input: { folderId } }]);
    assert.match(panel.textContent, en ? /Experimental.*excluding subdecks/ : folderId ? /本牌组.*不合并子牌组/ : /全局默认配置/);
    assert.match(panel.textContent, en ? /historical pass rate/ : /历史评价通过率/);
    assert.ok(status.textContent.includes(version));
    assert.doesNotMatch(status.textContent,/FSRS-7/);
    assert.match(status.textContent, en ? /Custom model parameters/ : /模型默认参数/);
    assert.match(status.textContent, /86%.*100.*365.*1\.2346.*70%.*97%/);
    if (en) assert.doesNotMatch(panel.textContent, /\p{Script=Han}/u);
    for (const patch of [
      { version:'unsupported' },
      { reason: 'missing', recommendedRetention: null, minWorkloadIndex: null },
      { recommendedRetention: NaN }, { minWorkloadIndex: Infinity }, { samples: 0 },
    ]) {
      reply = () => ({ ...report, ...patch });
      await button.onclick();
      assert.match(status.textContent, en ? /unavailable/ : /不可用/);
      if (patch.reason) assert.match(status.textContent, /missing/);
      assert.doesNotMatch(status.textContent, /86%|NaN|Infinity/);
    }
    reply = () => { throw Error('failed'); };
    await button.onclick();
    assert.match(status.textContent, /failed/);
    assert.equal(button.disabled, false);
    reply = () => report;
    await button.onclick();
    assert.match(status.textContent, /86%/);
    const pending = button.onclick();
    panel.isConnected = false;
    await pending;
    assert.doesNotMatch(status.textContent, /86%/);
    assert.deepEqual({ deck, state, profile }, initial);
    assert.ok(calls.splice(0).every(c => c.action === 'minimumRetention' && c.input.folderId === folderId));
  }
});

test('F08 模型重绘、关窗重入和真实层级优化锁均拒绝旧回执', async t => {
  const { DEFAULT_SETTINGS, renderReviewSettings, lockBatchSettings } = await load();
  const before = [global.document, global.window];
  t.after(() => { [global.document, global.window] = before; });
  global.document = { createElement: tag => new Element(tag) };
  const requests = [];
  global.window = { reading: { request: action => new Promise((ok, fail) => requests.push({ action, ok, fail })) } };
  const profile = { ...structuredClone(DEFAULT_SETTINGS), fsrsVersion: 'FSRS-6', rescheduleOnChange: false };
  let owner, shown, page;
  function open() {
    owner = { busy: false, result: null, note: '', pendingWeights: null };
    shown = true;
    render();
  }
  function render() {
    const active = owner, host = new Element('main');
    // 不主动拆除旧 DOM，以便单独验证窗口身份和模型快照检查。
    const find = text => host.all().find(n => n.tag === 'button' && n.textContent === text);
    const model = () => host.all().find(n => n.dataset.setting === 'fsrsVersion');
    host.querySelectorAll = selector => selector.startsWith('button:enabled')
      ? host.all().filter(n => n.tag === 'button' && !n.disabled && n.className !== 'optimization-stop') : [];
    renderReviewSettings(active, {
      deck: null, profile, inherit: false, container: () => host, section: () => host,
      field() {}, limitField() {}, hint() {}, collect: () => { profile.fsrsVersion = model().value; },
      rerender: render, batchHost: {
        current: () => shown && active === owner,
        lock: () => lockBatchSettings(host, profile),
        refresh: assert.fail, preview: assert.fail,
      },
    });
    page = { model: model(), min: find('估算最低建议留存率'), sim: find('模拟复习工作量'), batch: find('一键层级优化全部'), host };
  }
  const start = () => {
    const pending = Promise.all([page.min.onclick(), page.sim.onclick()]);
    const [min, sim] = requests.splice(0);
    assert.equal(min.action, 'minimumRetention');
    assert.equal(sim.action, 'simulateWorkload');
    const old = page;
    return async () => {
      min.ok({ version:'FSRS-6', source:'default', recommendedRetention:0.88, minWorkloadIndex:3, samples:10, horizonDays:365 });
      sim.fail(Error('late-failure'));
      await pending;
      for (const p of [old, page]) assert.doesNotMatch(p.host.textContent, /88%|late-failure/);
      assert.equal(old.min.disabled, true);
      assert.equal(old.sim.disabled, true);
    };
  };
  open();
  const swapped = start();
  profile.fsrsVersion = 'invalid';
  render();
  await swapped();
  profile.fsrsVersion = 'FSRS-6';
  render();
  const closed = start();
  shown = false;
  await closed();
  open();
  const reopened = start();
  open();
  await reopened();
  const locked = start();
  page.batch.onclick();
  const batch = requests.shift();
  assert.equal(batch.action, 'optimizeBatch');
  assert.equal(owner.busy, true);
  await locked();
  await Promise.all([page.min.onclick(), page.sim.onclick()]);
  assert.equal(requests.length, 0);
  batch.ok({ enabled: false, phase:'idle', results: [] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(owner.busy, false);
  assert.equal(page.min.disabled, false);
  assert.equal(page.sim.disabled, false);
});
