// 在真实分组推进逻辑上模拟 Worker 回包和关闭窗口时序。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { resolve } = require('node:path');
const { buildSync } = require('esbuild');
const { outputFiles } = buildSync({
  stdin: {
    contents: [
      "export { renderBatch } from './src/features/review-settings/optimize-batch.ts';",
      "export { lockBatchSettings } from './src/ui/preferences/collect-settings.ts';",
      "export { setLocale } from './src/core/i18n.ts';",
    ].join('\n'),
    resolveDir: resolve(__dirname, '..'),
  },
  bundle: true, write: false, platform: 'node', format: 'cjs',
});
const runtime = { exports: {} };
new Function('module', 'exports', 'require', outputFiles[0].text)(runtime, runtime.exports, require);
const { renderBatch, lockBatchSettings, setLocale } = runtime.exports;

class Element {
  constructor(tag) { this.tag = tag; this.children = []; }
  setAttribute(key, value) { this[key] = value; }
  append(...children) { this.children.push(...children); }
  all() { return [this, ...this.children.flatMap(node => node.all())]; }
}
const tick = () => new Promise(resolve => setImmediate(resolve));
const idle = { phase: 'idle', enabled: true, results: [], total: 0, token: '', nextTitle: '' };
const running = { ...idle, phase: 'running', total: 2, token: '1', nextTitle: 'Global' };
const partial = {
  ...running, token: '2', nextTitle: 'Parent',
  results: [{ folderId: null, title: 'Global', status: 'applied', reason: 'OK' }],
};
const done = {
  ...partial, token: '3', phase: 'done', nextTitle: '',
  results: [...partial.results, { folderId: 'p', title: 'Parent', status: 'failed', reason: 'Training failed' }],
};

function host(t, replies, reschedule = false) {
  const oldDocument = globalThis.document, oldWindow = globalThis.window;
  t.after(() => { globalThis.document = oldDocument; globalThis.window = oldWindow; setLocale('zh-CN'); });
  const state = { busy: false };
  const calls = [];
  let root, open = true, confirm = true, refreshed = 0, locked = false;
  globalThis.document = { createElement: tag => new Element(tag) };
  globalThis.window = {
    confirm: () => confirm,
    reading: {
      async request(name, input) {
        calls.push([name, input]);
        const next = replies.shift();
        if (next instanceof Error) throw next;
        return next;
      },
    },
  };
  const callbacks = {
    current: () => open,
    lock() { locked = true; return () => { locked = false; }; },
    async refresh() { refreshed++; },
  };
  function render() { root = renderBatch(state, reschedule, render, callbacks); }
  render();
  return {
    calls, state, callbacks,
    get locked() { return locked; },
    get refreshed() { return refreshed; },
    get text() { return root.all().filter(n => !n.hidden).map(n => n.textContent).join('\n'); },
    get inputs() {
      assert.ok(calls.every(([name]) => name === 'optimizeBatch'));
      return calls.map(([,input]) => input);
    },
    button(label) {
      const el = root.all().find(n => n.tag === 'button' && n.textContent === label && !n.hidden);
      assert.ok(el, label);
      return el;
    },
    close() { open = false; },
    decline() { confirm = false; },
  };
}

test('双击只启动一次，停止等当前组返回后不再发下一组，继续先复核再推进', async t => {
  const step = Promise.withResolvers();
  const h = host(t, [idle, running, step.promise, partial, { ...partial, token: 'resume' }, done]);
  h.button('一键层级优化全部').onclick();
  h.button('一键层级优化全部').onclick();
  await tick();
  assert.equal(h.locked, true);
  assert.match(h.text, /1\/2：Global/);
  h.button('停止优化').onclick();
  step.resolve(partial);
  await tick();
  assert.equal(h.refreshed, 1);
  assert.equal(h.locked, false);
  assert.match(h.text, /已保留进度，下一组：Parent/);
  assert.equal(h.calls.length, 3);
  h.button('继续上次优化').onclick();
  await tick();
  assert.deepEqual(h.inputs, [
    { action: 'status' }, { action: 'start', token: '' }, { action: 'step', token: '1' },
    { action: 'status' }, { action: 'resume', token: '2' }, { action: 'step', token: 'resume' },
  ]);
  assert.equal(h.refreshed, 2);
  assert.match(h.text, /已采用 1\/2 · 跳过 0 · 失败 1/);
  assert.match(h.text, /Parent · 失败 · Training failed/);
});

test('重开先显示未完成任务，放弃重跑使用 discard 返回的新令牌', async t => {
  setLocale('en');
  const h = host(t, [partial, partial, { ...idle, token: 'reset' }, running, partial, done]);
  h.button('Optimize each deck').onclick();
  await tick();
  assert.deepEqual(h.inputs, [{ action: 'status' }]);
  h.button('Discard progress and restart').onclick();
  await tick();
  assert.deepEqual(h.inputs.slice(1), [
    { action: 'status' }, { action: 'discard', token: '2' }, { action: 'start', token: 'reset' },
    { action: 'step', token: '1' }, { action: 'step', token: '2' },
  ]);
  assert.match(h.text, /Applied 1\/2 · Skipped 0 · Failed 1/);
  assert.doesNotMatch(h.text, /[\u4e00-\u9fff]/u);
});

test('令牌已变或用户取消放弃时都不删除进度', async t => {
  const h = host(t, [running, partial, partial]);
  h.button('一键层级优化全部').onclick();
  await tick();
  h.button('放弃进度并重新优化').onclick();
  await tick();
  assert.match(h.text, /进度已变化/);
  h.decline();
  h.button('放弃进度并重新优化').onclick();
  await tick();
  assert.deepEqual(h.inputs.map(x => x.action), ['status', 'status', 'status']);
});

test('关窗时正在训练的组可完成，完成后只刷新一次，不再发送 step', async t => {
  const step = Promise.withResolvers();
  const h = host(t, [idle, running, step.promise]);
  h.button('一键层级优化全部').onclick();
  await tick();
  h.close();
  step.resolve(partial);
  await tick();
  assert.equal(h.calls.length, 3);
  assert.equal(h.refreshed, 1);
  assert.equal(h.state.busy, false);
});

test('另一窗口开启重排时只读状态', async t => {
  const h = host(t, [{ ...idle, enabled: false }]);
  h.button('一键层级优化全部').onclick();
  await tick();
  assert.deepEqual(h.inputs, [{ action: 'status' }]);
  assert.match(h.text, /重排设置已变化/);
});

test('丢失回包后刷新生效配置，不能猜测本组是否成功或直接重试', async t => {
  const h = host(t, [idle, running, Error('reply lost')]);
  h.button('一键层级优化全部').onclick();
  await tick();
  assert.equal(h.calls.length, 3);
  assert.equal(h.refreshed, 1);
  assert.match(h.text, /reply lost/);
  assert.doesNotMatch(h.text, /层级优化完成/);
});

test('手填未保存的参数拦截批量操作且不覆盖文本框', async t => {
  const h = host(t, []);
  const field = { dataset: { memory: 'fsrsWeights' }, value: '0.1, 0.2' };
  const content = { querySelectorAll: query => query === '[data-memory]' ? [field] : [] };
  h.callbacks.lock = () => lockBatchSettings(content, { fsrsWeights: [1] });
  h.button('一键层级优化全部').onclick();
  await tick();
  assert.match(h.text, /请先保存手动修改/);
  assert.deepEqual(h.inputs, []);
  assert.equal(field.value, '0.1, 0.2');
});
