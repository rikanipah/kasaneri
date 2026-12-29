/** 同一设置窗口切换模型时，只有当前草稿进入保存对象。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { resolve } = require('node:path');
const { buildSync } = require('esbuild');
const { outputFiles } = buildSync({
  stdin: {
    contents: [
      "export { renderReviewSettings } from './src/features/review-settings/index.ts';",
      "export { collectSettings, lockBatchSettings } from './src/ui/preferences/collect-settings.ts';",
      "export { setLocale } from './src/core/i18n.ts';",
      "export { DEFAULT_SETTINGS } from './src/core/settings.ts';",
    ].join('\n'),
    resolveDir: resolve(__dirname, '..'),
  },
  bundle: true, platform: 'node', format: 'cjs', write: false,
});
const runtime = { exports: {} };
new Function('module', 'exports', 'require', outputFiles[0].text)(runtime, runtime.exports, require);
const { renderReviewSettings, collectSettings, lockBatchSettings, DEFAULT_SETTINGS, setLocale } = runtime.exports;

class Element {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.dataset = {};
    this.style = {};
    this.classList = { add() {}, remove() {} };
  }
  append(...nodes) { this.children.push(...nodes); }
  setAttribute(name, value) { this[name] = value; }
  all() { return [this, ...this.children.flatMap(n => n instanceof Element ? n.all() : [])]; }
  querySelectorAll(selector) {
    const key = { '[data-setting]': 'setting', '[data-memory]': 'memory' }[selector];
    return key ? this.all().filter(n => n.dataset[key]) : [];
  }
}

function mount(t, grouped, profile) {
  const previous = [globalThis.document, globalThis.HTMLInputElement];
  t.after(() => {
    [globalThis.document, globalThis.HTMLInputElement] = previous;
    setLocale('zh-CN');
  });
  globalThis.HTMLInputElement = class extends Element {};
  globalThis.document = { createElement: tag => tag === 'input' ? new HTMLInputElement(tag) : new Element(tag) };
  const deck = grouped ? { folderId: 'test', effective: profile, inherited: DEFAULT_SETTINGS } : null;
  const state = { result: null, busy: false, note: '', pendingWeights: null };
  let root, hints;
  const collect = () => collectSettings(root, profile, deck, false);
  function rerender() {
    root = new Element('main');
    hints = [];
    renderReviewSettings(state, {
      profile, deck, inherit: false, section: () => root, container: () => root,
      collect, rerender, hint: text => hints.push(text), field() {}, limitField() {},
    });
  }
  rerender();
  return {
    collect, state,
    get model() { return root.all().find(n => n.dataset.setting === 'fsrsVersion'); },
    get weights() { return root.all().find(n => n.dataset.memory === 'fsrsWeights'); },
    switchTo(version) { this.model.value = version; this.model.onchange(); },
    hint() { return hints.join('\n'); },
    batch(saved) { return lockBatchSettings(root, saved); },
  };
}

for (const grouped of [false, true]) {
  test((grouped ? '牌组' : '全局') + '仅提供 FSRS-6，拒绝未知选项，重开使用已保存参数', t => {
    const profile = structuredClone(DEFAULT_SETTINGS);
    const ui = mount(t, grouped, profile);
    assert.deepEqual(ui.model.children.map(n => n.value), ['FSRS-6']);
    assert.equal(ui.model.value, 'FSRS-6');
    const six = Array(21).fill(0.2).join(' ');
    ui.weights.value = six;
    ui.switchTo('unknown');
    assert.equal(profile.fsrsVersion, 'FSRS-6');
    assert.equal(ui.weights.value, six);
    ui.switchTo('FSRS-6');
    ui.collect();
    assert.deepEqual(profile.fsrsWeights, Array(21).fill(0.2));
    ui.weights.value = '';
    const fresh = mount(t, grouped, structuredClone(profile));
    assert.equal(fresh.weights.value, Array(21).fill(0.2).join(', '));
  });
}

test('未保存的参数阻止层级训练，英文提醒可见', t => {
  setLocale('en');
  const ui = mount(t, false, structuredClone(DEFAULT_SETTINGS));
  ui.weights.value = Array(21).fill(0.2).join(' ');
  assert.match(ui.hint(), /FSRS-6 defaults/);
  assert.throws(() => ui.batch(DEFAULT_SETTINGS), /save/i);
});
