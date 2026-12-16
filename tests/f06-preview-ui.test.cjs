// 在最小 DOM 中执行实际设置确认流程，检查令牌边界与双语展示。
const assert = require('node:assert/strict');
const { resolve } = require('node:path');
const { test } = require('node:test');
const { buildSync } = require('esbuild');

const { outputFiles } = buildSync({
  stdin: {
    contents: [
      "export * from './src/ui/workspace/reschedule-dialog.ts';",
      "export { setLocale } from './src/core/i18n.ts';",
      "export { renderReviewSettings } from './src/features/review-settings/index.ts';",
      "export { DEFAULT_SETTINGS } from './src/core/settings.ts';",
    ].join('\n'),
    resolveDir: resolve(__dirname, '..'),
  },
  bundle: true, platform: 'node', format: 'cjs', write: false,
});
const runtime = { exports: {} };
new Function('module', 'exports', 'require', outputFiles[0].text)(runtime, runtime.exports, require);
const { saveConfiguration, saveDeckConfiguration, setLocale, renderReviewSettings, DEFAULT_SETTINGS } = runtime.exports;

class Element {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.dataset = {};
    this.classList = { add() {}, remove() {} };
    this.style = {};
    this.isConnected = true;
  }
  append(...children) { this.children.push(...children); }
  setAttribute(key, value) { this[key] = value; }
  showModal() { this.open = true; }
  close(value = '') { this.returnValue = value; this.open = false; this.onclose(); }
  remove() { this.isConnected = false; }
  all() { return [this, ...this.children.flatMap(child => child instanceof Element ? child.all() : [])]; }
  text() { return this.all().map(x => x.textContent || '').filter(Boolean).join('\n'); }
}

const total = {
  participating: 10, earlier: 5, later: 3, unchanged: 2, newlyDue: 4, skipped: 7,
  reasons: { 'history-gap': 1, 'missing-fast': 2, 'invalid-state': 3, 'invalid-interval': 1 },
};
const empty = {
  participating: 0, earlier: 0, later: 0, unchanged: 0, newlyDue: 0, skipped: 0,
  reasons: { 'history-gap': 0, 'missing-fast': 0, 'invalid-state': 0, 'invalid-interval': 0 },
};
const summary = { deckCount: 2, total, decks: [{ deckId: 'a', ...total }, { deckId: 'b', ...empty }] };

function host(t, locale = 'zh-CN') {
  const old = globalThis.document;
  t.after(() => { globalThis.document = old; setLocale('zh-CN'); });
  setLocale(locale);
  const body = new Element('body');
  globalThis.document = { body, createElement: tag => new Element(tag) };
  return async () => {
    await new Promise(resolve => setImmediate(resolve));
    const dialog = body.children.at(-1);
    assert.equal(dialog?.open, true);
    const [cancel, accept] = dialog.all().filter(x => x.tag === 'button');
    assert.equal(cancel.autofocus, true);
    return { dialog, cancel, accept };
  };
}

for (const deck of [false, true]) {
  const save = deck ? saveDeckConfiguration : saveConfiguration;
  const input = deck ? { folderId: 'a', overrides: null } : { settings: {}, shortcuts: {} };
  const prefix = deck ? 'deckConfig' : 'config';

  test(prefix + ' 在无重排时原样保存，且不打开对话框', async t => {
    host(t);
    const calls = [];
    const result = await save(async (action, value) => {
      calls.push(action);
      assert.deepEqual(value, input);
      return action === prefix + 'Preview' ? null : 'saved';
    }, input);
    assert.deepEqual(calls, [prefix + 'Preview', prefix + 'Save']);
    assert.equal(result, 'saved');
    assert.equal(document.body.children.length, 0);
  });

  test(prefix + ' 取消或关闭只作废本次预览，不提交参数', async t => {
    const current = host(t);
    const calls = [];
    const result = save(async (action, value) => {
      calls.push([action, value]);
      return { token: 'once', summary };
    }, input);
    const { dialog, cancel } = await current();
    assert.match(dialog.text(), /涉及 2 个牌组.*\n参与重排 10 张\n提前 5 张 · 延后 3 张 · 不变 2 张/);
    assert.match(dialog.text(), /从未来移至本学习日或更早：4 张\n跳过 7 张/);
    assert.match(dialog.text(), /复习历史不完整：1 张\n缺少 FSRS-7 快轨：2 张\n记忆状态无效：3 张\n复习间隔无效：1 张/);
    assert.match(dialog.text(), /先修未解锁、搁置/);
    if (deck) dialog.close();
    else cancel.onclick();
    assert.equal(await result, null);
    assert.deepEqual(calls, [[prefix + 'Preview', input], ['configPreviewCancel', { token: 'once' }]]);
    assert.equal(dialog.isConnected, false);
  });

  test(prefix + ' 英文按需展示分组及空组，过期后重新预览并二次确认', async t => {
    const current = host(t, 'en');
    let n = 0;
    const calls = [];
    const result = save(async (action, value) => {
      calls.push([action, value]);
      if (action === prefix + 'Preview') return { token: String(++n), summary: n === 1 ? summary : { ...summary, total: empty, decks: [], deckCount: 0 } };
      if (action === 'deckConfig') {
        if (value.folderId === 'b') throw Error('deleted');
        return { path: 'Root / <b>A</b>' };
      }
      if (action !== prefix + 'Confirm') throw Error(action);
      if (n === 1) throw Error(deck ? 'Preview expired. Please preview again.' : '预览已失效，请重新预览。');
      return 'saved';
    }, input);
    const first = await current();
    assert.equal(calls.length, 1);
    assert.match(first.dialog.text(), /Earlier: 5 · Later: 3 · Unchanged: 2/);
    assert.match(first.dialog.text(), /Incomplete review history: 1/);
    assert.doesNotMatch(first.dialog.text(), /[\u4e00-\u9fff]/u);
    const details = first.dialog.all().find(x => x.tag === 'details');
    details.open = true;
    await details.ontoggle();
    await details.ontoggle();
    assert.deepEqual(details.all().filter(x => x.tag === 'h4').map(x => x.textContent), ['Root / <b>A</b>', 'b']);
    assert.match(details.text(), /Cards to reschedule: 0/);
    first.accept.onclick();
    const stale = await current();
    assert.equal(n, 1);
    assert.equal(stale.accept.textContent, 'Preview again');
    stale.accept.onclick();
    const second = await current();
    assert.match(second.dialog.text(), /Affected decks: 0/);
    assert.equal(calls.length, 5);
    second.accept.onclick();
    assert.equal(await result, 'saved');
    assert.deepEqual(calls, [
      [prefix + 'Preview', input], ['deckConfig', { folderId: 'a' }], ['deckConfig', { folderId: 'b' }],
      [prefix + 'Confirm', { token: '1' }], [prefix + 'Preview', input], [prefix + 'Confirm', { token: '2' }],
    ]);
  });

  test(prefix + ' 过期后计划消失也不能沿用旧同意直接保存', async t => {
    const current = host(t);
    const calls = [];
    const result = save(async action => {
      calls.push(action);
      if (action === prefix + 'Confirm') throw Error('预览已失效，请重新预览。');
      return calls.length === 1 ? { token: 'old', summary } : null;
    }, input);
    (await current()).accept.onclick();
    (await current()).accept.onclick();
    await assert.rejects(result, /预览已失效/);
    assert.deepEqual(calls, [prefix + 'Preview', prefix + 'Confirm', prefix + 'Preview']);
  });

  test(prefix + ' 重排开关仅出现在默认复习', t => {
    host(t);
    const fields = [];
    const root = new Element('div');
    renderReviewSettings({ result: null, note: '', pendingWeights: null, busy: false }, {
      deck: deck ? { folderId: 'a' } : null, inherit: false, profile: DEFAULT_SETTINGS,
      section: () => root, container: () => root, field: (_, key) => fields.push(key), hint() {}, limitField() {},
    });
    assert.equal(fields.includes('rescheduleOnChange'), !deck);
  });
}
