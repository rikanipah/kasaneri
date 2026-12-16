// Schema 47 集成交叉回归：F02 三入口与 R02 全局搁置开关在同一设置页互不遮蔽。
const assert = require('node:assert/strict');
const { resolve } = require('node:path');
const { test } = require('node:test');
const { buildSync } = require('esbuild');

const root = resolve(__dirname, '..');
const { outputFiles } = buildSync({
  stdin: {
    contents: [
      "export { renderReviewSettings } from './src/features/review-settings/index.ts';",
      "export { setLocale } from './src/core/i18n.ts';",
      "export { DEFAULT_SETTINGS } from './src/core/settings.ts';",
    ].join('\n'),
    resolveDir: root,
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
  logLevel: 'silent',
});
const mod = { exports: {} };
new Function('module', 'exports', 'require', outputFiles[0].text)(mod, mod.exports, require);
const { DEFAULT_SETTINGS, renderReviewSettings, setLocale } = mod.exports;

class El {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.style = {};
    this.dataset = {};
    this.checked = false;
    this.disabled = false;
    this.hidden = false;
    this.classList = { add() {}, remove() {} };
  }
  append(...children) {
    this.children.push(...children);
  }
  setAttribute(name, value) {
    this[name] = value;
  }
  get textContent() {
    return this.children.map(child => (typeof child === 'string' ? child : child.textContent)).join('');
  }
  set textContent(value) {
    this.children = [String(value ?? '')];
  }
  querySelector() {
    return null;
  }
}
function* walk(node) {
  yield node;
  for (const child of node.children) if (child instanceof El) yield* walk(child);
}
function render(t, deck) {
  const oldDocument = globalThis.document;
  const oldWindow = globalThis.window;
  t.after(() => {
    globalThis.document = oldDocument;
    globalThis.window = oldWindow;
    setLocale('zh-CN');
  });
  setLocale('zh-CN');
  let screen;
  let group;
  globalThis.document = {
    createElement: tag => new El(tag),
    querySelector: () => null,
  };
  globalThis.window = { confirm: () => false, reading: { request: () => Promise.resolve() } };
  const section = name => {
    group = new El('section');
    group.heading = name;
    screen.append(group);
    return group;
  };
  const rerender = () => {
    screen = new El('settings');
    group = screen;
    renderReviewSettings(
      { result: null, note: '', pendingWeights: null, busy: false },
      {
        deck,
        inherit: false,
        profile: { ...DEFAULT_SETTINGS, fsrsWeights: [] },
        container: () => group,
        section,
        hint: text => group.append(text),
        field: label => group.append(label),
        limitField: label => group.append(label),
        collect: () => {},
        rerender,
        breakInherit: () => {},
      },
    );
  };
  rerender();
  return [...walk(screen)]
    .filter(el => el instanceof El)
    .map(el => el.textContent)
    .join(' ');
}

test('F02×R02：全局设置同页同时呈现层级优化入口、同批比较与三项全局搁置开关', t => {
  const text = render(t, null);
  for (const label of [
    '一格不显示',
    '同时比较当前参数',
    '优化全局默认参数',
    '一键层级优化全部',
    '搁置新卡阶段的直接先修父卡至下一学习日',
    '搁置复习阶段的直接先修父卡至下一学习日',
    '搁置学习中的直接先修父卡至下一学习日',
  ]) {
    if (label === '一格不显示') continue;
    assert.ok(text.includes(label), '缺少：' + label);
  }
});

test('F02×R02：单牌组页保留优化入口而不重复显示全局搁置开关', t => {
  const text = render(t, { folderId: 'deck-x' });
  assert.ok(text.includes('一键优化本牌组参数'));
  assert.equal(text.includes('搁置新卡阶段的直接先修父卡至下一学习日'), false);
});
