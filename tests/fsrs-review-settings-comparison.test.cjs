// 真实设置分区渲染在最小 DOM 宿主上，只检查这条预览动作及双语展示。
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
const exportsModule = { exports: {} };
new Function('module', 'exports', 'require', outputFiles[0].text)(exportsModule, exportsModule.exports, require);
const { DEFAULT_SETTINGS, renderReviewSettings, setLocale } = exportsModule.exports;

class Element {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.style = {};
    this.dataset = {};
    this.checked = false;
    this.disabled = false;
    this.hidden = false;
    this.classList = {
      add: name => {
        this.className = [...new Set([...(this.className ?? '').split(/\s+/), name])].join(' ').trim();
      },
      remove: name => {
        this.className = (this.className ?? '').split(/\s+/).filter(value => value !== name).join(' ');
      },
    };
  }

  append(...children) { this.children.push(...children); }
  setAttribute(name, value) { this[name] = value; }
  get textContent() {
    return this.children.map(child => typeof child === 'string' ? child : child.textContent).join('');
  }
  set textContent(s) { this.children = [String(s ?? '')]; }
  querySelector(tag) { return [...nodes(this)].find(el => el.tag === tag) ?? null; }
}

function *nodes(root) {
  yield root;
  for (const child of root.children) if (child instanceof Element) yield* nodes(child);
}
const headline = {
  zh: {
    option: '同时比较当前参数', run: '优化全局默认参数', deck: '一键优化本牌组参数',
    fill: '应用优化参数', batch: '一键全局优化（逐个牌组）',
  },
  en: {
    option: 'Also compare with current parameters', run: 'Optimize global defaults', deck: 'Optimize this deck',
    fill: 'Apply optimized parameters', batch: 'Optimize each deck',
  },
};

const preview = {
  weights: [0.42, 0.57],
  reviewCount: 320,
  trainingItemCount: 288,
  cardCount: 32,
  durationMs: 210,
  evaluation: null,
  currentEvaluation: null,
};
const comparison = {
  method: 'same-training-samples',
  status: 'compared',
  sampleCount: 288,
  current: { logLoss: 0.4286, rmseBins: 0.1264 },
  candidate: { logLoss: 0.3712, rmseBins: 0.1099 },
};

function host(t, lang, response, deck = null, inherit = false) {
  const oldDocument = globalThis.document, oldWindow = globalThis.window;
  t.after(() => {
    globalThis.document = oldDocument;
    globalThis.window = oldWindow;
    setLocale('zh-CN');
  });
  setLocale(lang === 'en' ? 'en' : 'zh-CN');
  let screen, group;
  let broke = 0;
  const state = { result: null, note: '', pendingWeights: null, busy: false };
  const events = [];
  const profile = { ...DEFAULT_SETTINGS, fsrsWeights: [0.21, 0.55] };
  const currentNodes = () => [...nodes(screen)];
  const cls = elem => (elem.className ?? '').split(/\s+/);
  globalThis.document = {
    createElement: tag => new Element(tag),
    querySelector(selector) {
      const name = selector.split(' ').at(-1).slice(1);
      return currentNodes().find(el => cls(el).includes(name)) ?? null;
    },
  };
  globalThis.window = {
    confirm: () => true,
    reading: {
      request(action, payload) {
        events.push({ action, payload });
        return Promise.resolve(response(action, payload));
      },
    },
  };
  const section = name => {
    group = new Element('section');
    group.heading = name;
    screen.append(group);
    return group;
  };
  const rerender = () => {
    screen = new Element('settings');
    group = screen;
    renderReviewSettings(state, {
      deck, inherit, profile, container: () => group, section,
      hint: text => group.append(text), field: () => {}, limitField: () => {},
      collect: () => {}, rerender, breakInherit: () => { broke++; },
    });
  };
  rerender();
  return {
    state, events, profile, labels: headline[lang],
    get broke() { return broke; },
    get text() { return screen.textContent; },
    get textarea() { return currentNodes().find(e => e.tag === 'textarea'); },
    button: label => currentNodes().find(e => e.tag === 'button' && e.textContent === label),
    checkbox() {
      const heading = currentNodes().find(e => e.tag === 'label' && e.textContent === headline[lang].option);
      assert.ok(heading, 'the existing optimizer should contain the new labelled checkbox');
      const input = heading.children.find(e => e instanceof Element && e.type === 'checkbox');
      assert.ok(input);
      return input;
    },
    enable() {
      const input = this.checkbox();
      input.checked = true;
      input.onchange();
    },
    async settled() {
      for (let i = 0; i < 12 && state.busy; i++) await new Promise(resolveTick => setImmediate(resolveTick));
      assert.equal(state.busy, false, 'the single preview action settled');
    },
  };
}

test('默认关闭：原一键优化仍只发原请求，仍显示旧提示和手动填入', async t => {
  const h = host(t, 'zh', () => ({ ...preview, comparison }));
  assert.equal(h.checkbox().checked, false);
  assert.equal(Object.hasOwn(h.checkbox().dataset, 'setting'), false);
  h.button(h.labels.run).onclick();
  await h.settled();
  assert.deepEqual(h.events, [{ action: 'optimizeDeck', payload: {
    folderId: null, modelVersion: 'FSRS-6', enableShortTerm: h.profile.enableShortTerm,
    currentWeights: [0.21, 0.55], evaluate: false,
  } }]);
  assert.match(h.text, /输入 32 张卡、320 条评价，生成 288 个训练样本/);
  assert.doesNotMatch(h.text, /对数损失 0\.429/);
  assert.equal(h.textarea.value, '0.21, 0.55');
  assert.ok(h.button(h.labels.fill));
});

test('牌组自选：忙时不会重复训练，中英各看真实路由展示；单击填入仍是独立动作', async t => {
  for (const lang of ['zh', 'en']) {
    await t.test(lang, async sub => {
      let finish;
      const h = host(sub, lang, () => new Promise(done => { finish = done; }), { folderId: 'review-test' }, true);
      assert.equal(h.checkbox().checked, false);
      h.enable();
      const button = h.button(h.labels.deck);
      button.onclick();
      button.onclick();
      assert.equal(h.checkbox().disabled, true);
      assert.deepEqual(h.events, [{ action: 'optimizeDeck', payload: {
        folderId: 'review-test', modelVersion: 'FSRS-6', enableShortTerm: h.profile.enableShortTerm,
        currentWeights: [0.21, 0.55], evaluate: false, compareTrainingSamples: true,
      } }]);
      finish({ ...preview, comparison });
      await h.settled();
      assert.equal(h.checkbox().checked, true, 'transient user selection survives rerender');
      if (lang === 'en') {
        assert.match(h.text, /same 288 training samples/);
        assert.match(h.text, /Current parameters: log loss 0\.429, binned RMSE 0\.126/);
        assert.match(h.text, /Candidate parameters: log loss 0\.371, binned RMSE 0\.110/);
      } else {
        assert.match(h.text, /同一批 288 个训练样本/);
        assert.match(h.text, /当前生效参数：对数损失 0\.429，分箱 RMSE 0\.126/);
        assert.match(h.text, /候选参数：对数损失 0\.371，分箱 RMSE 0\.110/);
      }
      assert.equal(h.textarea.value, '0.21, 0.55');
      assert.equal(h.broke, 0);
      assert.equal(h.state.pendingWeights, null);
      h.button(h.labels.fill).onclick();
      assert.equal(h.textarea.value, '0.42, 0.57');
      assert.equal(h.broke, 1);
      assert.deepEqual(h.profile.fsrsWeights, [0.21, 0.55]);
      assert.equal(h.events.length, 1, 'filling does not send a save or another training request');
    });
  }
});

test('无法评分、旧 Worker 没返回、非法分数：明确不可比但不掩盖训练结果', async t => {
  const invalid = { ...comparison, candidate: { logLoss: Infinity, rmseBins: 0.1 } };
  const cases = [
    ['模型不符', { ...comparison, status: 'not-compared', reason: 'model-mismatch' }, /当前生效模型不同/],
    ['数据不可比', { ...comparison, status: 'not-compared', reason: 'evaluation-failed' }, /无法比较这批历史记录/],
    ['无字段', undefined, /无法比较这批历史记录/],
    ['非有限', invalid, /无法比较这批历史记录/],
  ];
  for (const [name, outcome, message] of cases) {
    await t.test(name, async sub => {
      const h = host(sub, 'zh', () => ({ ...preview, ...(outcome ? { comparison: outcome } : {}) }));
      h.enable();
      h.button(h.labels.run).onclick();
      await h.settled();
      assert.equal(h.events.length, 1);
      assert.match(h.text, message);
      assert.match(h.text, /320 条评价/);
      assert.doesNotMatch(h.text, /Infinity|NaN|候选参数：对数损失/);
      assert.ok(h.button(h.labels.fill));
      assert.equal(h.textarea.value, '0.21, 0.55');
    });
  }
});

test('勾着只读预览也不接原批量优化，取消勾选后下一次恢复原预览请求', async t => {
  const h = host(t, 'en', (action, payload) => action === 'optimizeBatch' ? {
    enabled: true,
    phase: { status: 'idle', start: 'running', step: 'done' }[payload.action],
    token: payload.action === 'status' ? '' : 'one', total: 1, nextTitle: 'Demo',
    results: payload.action === 'step' ? [{ folderId: 'demo', title: 'Demo', status: 'applied', reason: 'OK' }] : [],
  } : { ...preview, comparison });
  h.enable();
  h.button(h.labels.batch).onclick();
  await h.settled();
  assert.deepEqual(h.events, [
    { action: 'optimizeBatch', payload: { action: 'status' } },
    { action: 'optimizeBatch', payload: { action: 'start', token: '' } },
    { action: 'optimizeBatch', payload: { action: 'step', token: 'one' } },
  ]);
  const input = h.checkbox();
  input.checked = false;
  input.onchange();
  h.button(h.labels.run).onclick();
  await h.settled();
  assert.equal(h.events.length, 4);
  assert.equal(h.events[3].action, 'optimizeDeck');
  assert.equal(Object.hasOwn(h.events[3].payload, 'compareTrainingSamples'), false);
  assert.doesNotMatch(h.text, /same 288 training samples/);
});
