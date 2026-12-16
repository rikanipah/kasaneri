// 用实际重排对话框执行批量训练、一次确认和断点恢复，Worker 只提供确定的状态序列。
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { resolve } = require('node:path');
const { buildSync } = require('esbuild');
const { outputFiles } = buildSync({
  stdin: {
    contents: [
      "export { renderBatch } from './src/features/review-settings/optimize-batch.ts';",
      "export { askReschedule } from './src/ui/workspace/reschedule-dialog.ts';",
      "export { setLocale } from './src/core/i18n.ts';",
    ].join('\n'),
    resolveDir: resolve(__dirname, '..'),
  },
  bundle: true, write: false, platform: 'node', format: 'cjs',
});
const runtime = { exports: {} };
new Function('module', 'exports', 'require', outputFiles[0].text)(runtime, runtime.exports, require);
const { renderBatch, askReschedule, setLocale } = runtime.exports;

class Element {
  constructor(tag) { this.tag = tag; this.children = []; this.isConnected = true; }
  setAttribute(key, value) { this[key] = value; }
  append(...children) { this.children.push(...children); }
  all() { return [this, ...this.children.flatMap(child => child.all())]; }
  showModal() { this.open = true; }
  close(value = '') { this.returnValue = value; this.open = false; this.onclose(); }
  remove() { this.isConnected = false; }
  text() { return this.all().map(x => x.textContent).filter(Boolean).join('\n'); }
}
const tick = () => new Promise(resolve => setImmediate(resolve));
const idle = { phase: 'idle', enabled: true, total: 0, results: [], token: '', nextTitle: '' };
const running = { ...idle, phase: 'running', total: 2, token: 'A', nextTitle: 'Global' };
const staged = { folderId: null, title: 'Global', status: 'staged', reason: 'OK' };
const skipped = { folderId: 'x', title: 'Deck', status: 'skipped', reason: 'No improvement' };
const trained = { ...running, token: 'B', results: [staged], nextTitle: 'Deck' };
const ready = { ...trained, phase: 'ready', token: 'C', results: [staged, skipped], nextTitle: '' };
const total = { participating: 3, earlier: 1, later: 2, unchanged: 0, skipped: 1, newlyDue: 1, reasons: { 'history-gap': 1 } };
const summary = { deckCount: 1, total, decks: [{ ...total, deckId: 'x' }] };
const preview = { ...ready, phase: 'preview', token: 'D', summary };
const saving = { ...ready, phase: 'saving', token: 'E', completed: 0, nextTitle: 'Global' };
const saved = { ...saving, token: 'F', completed: 1, results: [{ ...staged, status: 'applied' }, skipped], nextTitle: 'Deck' };
const done = { ...saved, token: 'G', phase: 'done', completed: 2, nextTitle: '' };

function host(t, replies, locale = 'zh-CN') {
  const oldDocument = globalThis.document, oldWindow = globalThis.window;
  t.after(() => { globalThis.document = oldDocument; globalThis.window = oldWindow; setLocale('zh-CN'); });
  setLocale(locale);
  const body = new Element('body');
  const calls = [], state = { busy: false };
  let root, refreshes = 0;
  globalThis.document = { createElement: tag => new Element(tag), body };
  globalThis.window = { reading: {
    async request(name, input) {
      calls.push([name, input]);
      const value = replies.shift();
      if (value instanceof Error) throw value;
      return value;
    },
  }};
  const render = () => {
    root = renderBatch(state, true, render, {
      current: () => true,
      lock: () => () => {},
      refresh: async () => { refreshes++; },
      preview: (info, details) => askReschedule(async () => ({ path: 'Root / Deck' }), info, details),
    });
  };
  render();
  return {
    get text() { return root.text(); },
    get refreshes() { return refreshes; },
    get dialog() { return body.children.at(-1); },
    get calls() {
      assert.ok(calls.every(([name]) => name === 'optimizeBatchDraft'));
      return calls.map(([, input]) => input);
    },
    async click(label = locale === 'en' ? 'Optimize each deck' : '一键层级优化全部') {
      const button = root.all().find(x => x.textContent === label && !x.hidden);
      assert.ok(button && !button.disabled, label);
      button.onclick();
      await tick();
    },
    async accept() {
      this.dialog.all().find(x => x.className === 'primary').onclick();
      await tick();
    },
  };
}

test('整批预览一次，逐组训练结果和实际到期日同时呈现，确认后才逐组保存', async t => {
  const h = host(t, [idle, running, trained, ready, preview, saving, saved, done]);
  await h.click();
  assert.deepEqual(h.calls, [
    { action: 'status' }, { action: 'start', token: '' }, { action: 'step', token: 'A' },
    { action: 'step', token: 'B' }, { action: 'preview', token: 'C' },
  ]);
  assert.match(h.dialog.text(), /待采用 1 · 已采用 0 · 跳过 1 · 失败 0/);
  assert.match(h.dialog.text(), /Deck · 已跳过 · No improvement/);
  assert.match(h.dialog.text(), /提前 1 张 · 延后 2 张 · 不变 0 张/);
  const decks = h.dialog.all().find(x => x.ontoggle);
  decks.open = true;
  await decks.ontoggle();
  assert.match(decks.text(), /Root \/ Deck/);
  await h.accept();
  assert.deepEqual(h.calls.slice(5), [
    { action: 'confirm', token: 'D' }, { action: 'step', token: 'E' }, { action: 'step', token: 'F' },
  ]);
  assert.match(h.text, /层级优化完成：已采用 1\/2 · 跳过 1/);
  assert.equal(h.refreshes, 1);
});

test('已展示的预览重开后重新复核，取消使用新令牌且无确认或保存', async t => {
  const h = host(t, [preview, preview, ready, { ...preview, token: 'new' }, idle]);
  await h.click();
  await h.click('继续上次优化');
  h.dialog.close();
  await tick();
  assert.deepEqual(h.calls.slice(2), [
    { action: 'resume', token: 'D' }, { action: 'preview', token: 'C' }, { action: 'discard', token: 'new' },
  ]);
  assert.match(h.text, /本批候选未应用/);
});

test('停止等待当前组，保存阶段续跑不二次确认且允许显式重跑', async t => {
  const pending = Promise.withResolvers();
  const h = host(t, [idle, ready, preview, saving, pending.promise, saved, { ...saved, token: 'resume' }, done]);
  await h.click();
  await h.accept();
  assert.match(h.text, /正在保存 1\/2/);
  await h.click('停止优化');
  pending.resolve(saved);
  await tick();
  assert.match(h.text, /保存进度 1\/2/);
  assert.match(h.text, /放弃进度/);
  await h.click('继续上次优化');
  assert.deepEqual(h.calls.slice(-3), [{ action: 'status' }, { action: 'resume', token: 'F' }, { action: 'step', token: 'resume' }]);
  assert.equal(h.calls.filter(x => x.action === 'confirm').length, 1);
});

test('已保存部分进度后外部变化退回重训，不能凭旧确认写入', async t => {
  const h = host(t, [saved, saved, trained, ready, preview, idle]);
  await h.click();
  assert.match(h.text, /放弃进度/);
  await h.click('继续上次优化');
  assert.equal(h.dialog.open, true);
  assert.deepEqual(h.calls.slice(-2), [{ action: 'step', token: 'B' }, { action: 'preview', token: 'C' }]);
  h.dialog.close();
  await tick();
  assert.equal(h.calls.at(-1).action, 'discard');
});

test('无候选也显示空汇总，英文取消不发 confirm', async t => {
  const empty = { ...total, participating: 0, earlier: 0, later: 0, skipped: 0, newlyDue: 0, reasons: {} };
  const h = host(t, [idle, ready, { ...preview, results: [skipped], total: 1, summary: { deckCount: 0, total: empty, decks: [] } }, idle], 'en');
  await h.click();
  assert.match(h.dialog.text(), /Affected decks: 0/);
  assert.doesNotMatch(h.dialog.text(), /[\u4e00-\u9fff]/u);
  h.dialog.all().find(x => x.textContent === 'Cancel').onclick();
  await tick();
  assert.deepEqual(h.calls.map(x => x.action), ['status','start','preview','discard']);
});

test('确认回包丢失时不再直写，恢复前校验服务器状态', async t => {
  const h = host(t, [idle, ready, preview, Error('lost'), saved]);
  await h.click();
  await h.accept();
  assert.match(h.text, /lost/);
  await h.click('继续上次优化');
  assert.equal(h.calls.at(-1).action, 'status');
  assert.match(h.text, /放弃进度/);
});

test('已确认的保存断点只在明确选择重跑后放弃，重新开始使用新令牌', async t => {
  const h = host(t, [saved, saved, saved, { ...idle, token: 'reset' }, ready, preview]);
  await h.click();
  window.confirm = () => false;
  await h.click('放弃进度并重新优化');
  assert.deepEqual(h.calls.map(x => x.action), ['status','status']);
  window.confirm = () => true;
  await h.click('放弃进度并重新优化');
  assert.deepEqual(h.calls.slice(-3), [
    { action: 'restart', token: 'F' }, { action: 'start', token: 'reset' }, { action: 'preview', token: 'C' },
  ]);
});
