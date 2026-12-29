// F02：三入口递归范围、向上就近继承与 FSRS-6 100/299/301 健康检查状态机。
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const Module = require('node:module');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const {
  DEFAULT_SETTINGS,
  listOptimizationDecks,
  optimizationGlobalSummary,
  optimizeParameters,
  Repository,
  StudyService,
} = require('../dist/storage-test.cjs');

const specifier = '@open-spaced-repetition/binding';
const DEFAULT_FSRS6 = [
  0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666, 0.796, 1.4835, 0.0614, 0.2629,
  1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542,
];

function profile(version, overrides = {}) {
  return { ...DEFAULT_SETTINGS, fsrsVersion: version, enableShortTerm: true, fsrsWeights: [], ...overrides };
}

function inputs(folderId, version, extra = {}) {
  return {
    folderId,
    modelVersion: version,
    enableShortTerm: true,
    currentWeights: null,
    timezone: 'Asia/Shanghai',
    nextDayStartsAt: 4,
    comparisonProfile: profile(version),
    ...extra,
  };
}

function trainingRepository(rows, cards = 1) {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE nodes(id TEXT PRIMARY KEY, kind TEXT, deleted_at INTEGER);
    CREATE TABLE review_decks(id TEXT PRIMARY KEY, title TEXT, deleted_at INTEGER);
    CREATE TABLE review_cards(node_id TEXT PRIMARY KEY, review_deck_id TEXT, due_at INTEGER);
    CREATE TABLE review_log(event_id TEXT PRIMARY KEY, node_id TEXT, reviewed_at INTEGER, rating INTEGER, before_state TEXT, details TEXT, undone_at INTEGER);
  `);
  db.prepare("INSERT INTO review_decks VALUES ('deck','Synthetic',NULL)").run();
  const node = db.prepare("INSERT INTO nodes VALUES (?,'cloze',NULL)");
  const card = db.prepare("INSERT INTO review_cards VALUES (?,'deck',?)");
  const log = db.prepare('INSERT INTO review_log VALUES (?,?,?,?,?,?,NULL)');
  for (let index = 0; index < cards; index++) {
    const id = 'c' + index;
    node.run(id);
    card.run(id, 1700000000000);
  }
  for (let row = 0; row < rows; row++) {
    log.run('e' + row, 'c' + (row % cards), 1700000000000 + row * 1000, 1 + (row % 4), '{"state":2}', '{"durationMs":900}');
  }
  return {
    repository: { query: sql => db.prepare(sql) },
    close() {
      db.close();
    },
  };
}

function mockBinding(context, config = {}) {
  const create = Module.createRequire;
  const trace = { health: [], trained: 0, scored: [], converted: 0 };
  context.mock.method(Module, 'createRequire', path => {
    const load = create(path);
    return name => {
      const real = load(name);
      if (name !== specifier) return real;
      return {
        ...real,
        convertCsvToFsrsItemsWithCardIds(...args) {
          trace.converted++;
          if (config.items) {
            const count = config.items;
            return {
              items: Array.from({ length: count }, () => ({ reviews: config.invalid ? [] : [{rating:3,deltaT:0},{rating:3,deltaT:5}] })),
              cardIds: Array.from({ length: count }, (_, index) => index % Math.max(1, config.cards || 1)),
            };
          }
          return real.convertCsvToFsrsItemsWithCardIds(...args);
        },
        computeParameters(items, options) {
          trace.trained++;
          return config.train ? config.train(items, options) : real.computeParameters(items, options);
        },
        evaluateWithTimeSeriesSplits(items, options) {
          trace.health.push({ count: items.length });
          if (config.health) return config.health(items, options, trace.health.length);
          return real.evaluateWithTimeSeriesSplits(items, options);
        },
        FSRSBinding: function (weights) {
          const actual = config.evalScore ? null : new real.FSRSBinding(weights);
          return {
            evaluate(items, ids) {
              trace.scored.push({ count: items.length, weights });
              if (config.evalScore) return config.evalScore(weights, items, ids, trace.scored.length);
              return actual.evaluate(items, ids);
            },
          };
        },
      };
    };
  });
  return trace;
}

const score = (logLoss, rmseBins = 0.2) => ({ logLoss, rmseBins });

function improvedWeights() {
  const weights = DEFAULT_FSRS6.slice();
  weights[2] = 8;
  return weights;
}

function improvingScores(baselineLogLoss = 0.46, candidateHealth = 0.45) {
  return (weights, items, ids, call) => {
    if (call === 1) return score(0.5);
    if (call === 2) return score(0.4);
    return score(baselineLogLoss);
  };
}

function fakeHierarchy() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE nodes(id TEXT PRIMARY KEY, kind TEXT, deleted_at INTEGER);
    CREATE TABLE review_decks(id TEXT PRIMARY KEY, title TEXT, parent_id TEXT, position INTEGER, deleted_at INTEGER);
    CREATE TABLE review_cards(node_id TEXT PRIMARY KEY, review_deck_id TEXT, due_at INTEGER);
    CREATE TABLE review_log(event_id TEXT PRIMARY KEY, node_id TEXT, reviewed_at INTEGER, rating INTEGER, before_state TEXT, details TEXT, undone_at INTEGER);
    INSERT INTO review_decks VALUES ('root','root',NULL,1,NULL);
    INSERT INTO review_decks VALUES ('parent','parent','root',1,NULL);
    INSERT INTO review_decks VALUES ('child','child','parent',1,NULL);
    INSERT INTO review_decks VALUES ('grand','grand','child',1,NULL);
    INSERT INTO review_decks VALUES ('branch','branch',NULL,2,NULL);
  `);
  const node = db.prepare("INSERT INTO nodes VALUES (?,'cloze',NULL)");
  const card = db.prepare('INSERT INTO review_cards VALUES (?,?,?)');
  const log = db.prepare('INSERT INTO review_log VALUES (?,?,?,?,?,?,NULL)');
  const cardDeck = {
    '1101': ['parent', 6],
    '1102': ['parent', 5],
    '1201': ['child', 9],
    '1202': ['child', 8],
    '1301': ['grand', 23],
    '1302': ['grand', 21],
    '1303': ['grand', 17],
    '1401': ['branch', 28],
    '1402': ['branch', 25],
    '1403': ['branch', 20],
    '1501': ['branch', 7],
  };
  let serial = 0;
  for (const [id, [deck, count]] of Object.entries(cardDeck)) {
    node.run(id);
    card.run(id, deck, 1800000000000);
    for (let index = 0; index < count; index++) {
      serial++;
      log.run('r' + serial, id, 1800000000000 + index * 86400000, 1 + (index % 4), '{"state":2}', '{"durationMs":900}');
    }
  }
  // 控制行：一条撤销、一条非评价，必须被既有过滤排除。
  log.run('negative-undone', '1301', 1800000000000, 3, '{"state":2}', '{"durationMs":900}');
  db.prepare('UPDATE review_log SET undone_at=? WHERE event_id=?').run(1800000000001, 'negative-undone');
  log.run('negative-non-review', '1401', 1800000000000, 3, '{"state":2}', '{"anki":{"type":4}}');
  return { repository: { query: sql => db.prepare(sql) }, close: () => db.close() };
}

test('夹具 A：全局 169 与 root/parent/child/grand/branch 递归汇总且自顶向下', () => {
  const fake = fakeHierarchy();
  try {
    assert.equal(optimizationGlobalSummary(fake.repository).count, 169);
    const decks = listOptimizationDecks(fake.repository).map(row => [row.title, row.count]);
    assert.deepEqual(decks, [
      ['root', 89],
      ['parent', 89],
      ['child', 78],
      ['grand', 61],
      ['branch', 80],
    ]);
  } finally {
    fake.close();
  }
});

test('夹具 C：父组 FSRS-7，子组仅覆写目标记忆率时仍就近继承父级模型', async t => {
  const location = mkdtempSync(join(tmpdir(), 'kasaneri-f02-inherit-'));
  t.after(() => {
    assert.equal(resolve(location, '..'), resolve(tmpdir()));
    rmSync(location, { recursive: true, force: true });
  });
  const repo = new Repository(join(location, 'library'));
  try {
    const root = repo.zones.createContainer('review', 'Root');
    const parent = repo.zones.createContainer('review', 'Parent', root);
    const child = repo.zones.createContainer('review', 'Child', parent);
    const service = await StudyService.create(repo);
    await service.saveDeckConfig({ folderId: parent, overrides: { fsrsVersion: 'FSRS-7' } });
    await service.saveDeckConfig({ folderId: child, overrides: { desiredRetention: 0.93 } });
    const config = service.deckConfig(child);
    assert.equal(config.effective.fsrsVersion, 'FSRS-7');
    assert.equal(config.effective.desiredRetention, 0.93);
    assert.equal(config.effective.enableShortTerm, DEFAULT_SETTINGS.enableShortTerm);
    assert.equal(service.deckConfig(parent).effective.fsrsVersion, 'FSRS-7');
  } finally {
    repo.close();
  }
});

test('夹具 B：FSRS-6 有效训练样本 100/299 不调用健康检查并可采用，reviewCount>300 也不误判', async context => {
  for (const [name, rows, items] of [
    ['100 样本', 120, 100],
    ['299 样本', 320, 299],
  ]) {
    await context.test(name, async t => {
      const trace = mockBinding(t, {
        items,
        train: improvedWeights,
      });
      const db = trainingRepository(rows, 2);
      try {
        const result = await optimizeParameters(db.repository, inputs(null, 'FSRS-6'));
        assert.equal(result.trainingItemCount, items);
        assert.equal(result.reviewCount, rows);
        assert.equal(trace.health.length, 0, '少于 300 个有效训练样本不得调用时间切分检查');
        assert.equal(result.assessment.healthStatus, 'skipped-low-samples');
        assert.equal(result.assessment.healthChecked, false);
        assert.equal(result.assessment.fitImproved, true);
        assert.equal(result.assessment.eligibility, 'adoptable');
        assert.equal(result.assessment.reason, 'fit-improved');
      } finally {
        db.close();
      }
    });
  }
});

test('夹具 B：FSRS-6 300/301 样本必须调用健康检查，通过可采用、未过需确认、抛错禁止写入', async context => {
  for (const count of [300, 301]) await context.test(count + ' 通过', async t => {
    const trace = mockBinding(t, {
      items: count,
      train: improvedWeights,
      evalScore: () => score(0.46),
      health: () => score(0.45),
    });
    const db = trainingRepository(320, 2);
    try {
      const result = await optimizeParameters(db.repository, inputs(null, 'FSRS-6'));
      assert.equal(result.trainingItemCount, count);
      assert.equal(trace.health.length, 1);
      assert.equal(result.assessment.healthStatus, 'passed');
      assert.equal(result.assessment.healthChecked, true);
      assert.equal(result.assessment.candidateLogLoss, 0.45);
      assert.equal(result.assessment.baselineLogLoss, 0.46);
      assert.equal(result.assessment.eligibility, 'adoptable');
    } finally {
      db.close();
    }
  });

  await context.test('301 未通过', async t => {
    const trace = mockBinding(t, {
      items: 301,
      train: improvedWeights,
      evalScore: () => score(0.46),
      health: () => score(0.6),
    });
    const db = trainingRepository(320, 2);
    try {
      const result = await optimizeParameters(db.repository, inputs(null, 'FSRS-6'));
      assert.equal(trace.health.length, 1);
      assert.equal(result.assessment.healthStatus, 'failed');
      assert.equal(result.assessment.healthChecked, true);
      assert.equal(result.assessment.fitImproved, true);
      assert.equal(result.assessment.eligibility, 'confirm-required');
      assert.equal(result.assessment.reason, 'health-failed');
    } finally {
      db.close();
    }
  });

  await context.test('301 抛错', async t => {
    const trace = mockBinding(t, {
      items: 301,
      train: improvedWeights,
      evalScore: () => score(0.46),
      health: () => {
        throw Error('Synthetic health failure');
      },
    });
    const db = trainingRepository(320, 2);
    try {
      const result = await optimizeParameters(db.repository, inputs(null, 'FSRS-6'));
      assert.equal(trace.health.length, 1);
      assert.equal(result.assessment.healthStatus, 'error');
      assert.equal(result.assessment.eligibility, 'blocked');
      assert.equal(result.assessment.reason, 'health-error');
    } finally {
      db.close();
    }
  });
});

test('夹具 C：FSRS-7 标记 unsupported-model，不调用健康检查且不套用 300 阈值', async t => {
  const trace = mockBinding(t, {
    items: 400,
    train: () => Array.from({ length: 34 }, (_, index) => 0.1 + (index % 5) * 0.03),
    evalScore: improvingScores(),
    health: () => {
      throw Error('FSRS-7 must not run time-series health check');
    },
  });
  const db = trainingRepository(420, 2);
  try {
    const result = await optimizeParameters(db.repository, inputs(null, 'FSRS-7'));
    assert.equal(result.trainingItemCount, 400);
    assert.equal(trace.health.length, 0);
    assert.equal(result.assessment.healthStatus, 'unsupported-model');
    assert.equal(result.assessment.healthChecked, false);
    assert.equal(result.assessment.fitImproved, true);
    assert.equal(result.assessment.eligibility, 'adoptable');
  } finally {
    db.close();
  }
});

test('夹具 D：未改善、比较失败、健康报错与训练不足均禁止自动采用', async context => {
  await context.test('同批未改善 blocked', async t => {
    mockBinding(t, {
      items: 100,
      train: () => DEFAULT_FSRS6,
    });
    const db = trainingRepository(120, 2);
    try {
      const result = await optimizeParameters(db.repository, inputs(null, 'FSRS-6'));
      assert.equal(result.assessment.fitImproved, false);
      assert.equal(result.assessment.eligibility, 'blocked');
      assert.equal(result.assessment.reason, 'no-improvement');
    } finally {
      db.close();
    }
  });

  await context.test('比较失败 blocked', async t => {
    mockBinding(t, {
      items: 100,
      train: () => DEFAULT_FSRS6,
      invalid: true,
    });
    const db = trainingRepository(120, 2);
    try {
      const result = await optimizeParameters(db.repository, inputs(null, 'FSRS-6'));
      assert.equal(result.comparison.status, 'not-compared');
      assert.equal(result.comparison.reason, 'evaluation-failed');
      assert.equal(result.assessment.eligibility, 'blocked');
      assert.equal(result.assessment.reason, 'comparison-unavailable');
    } finally {
      db.close();
    }
  });

  await context.test('训练不足不返回可采用结果', async t => {
    mockBinding(t, { items: 20, train: () => DEFAULT_FSRS6, evalScore: improvingScores() });
    const db = trainingRepository(40, 2);
    try {
      await assert.rejects(
        optimizeParameters(db.repository, inputs(null, 'FSRS-6')),
        /No training reviews|可用复习记录太少/,
      );
    } finally {
      db.close();
    }
  });

  await context.test('转换后零样本抛错且不可采用', async t => {
    mockBinding(t, { items: 0, train: () => DEFAULT_FSRS6, evalScore: improvingScores() });
    const db = trainingRepository(60, 2);
    try {
      await assert.rejects(optimizeParameters(db.repository, inputs(null, 'FSRS-6')), /没有可用的训练记录|No usable/);
    } finally {
      db.close();
    }
  });
});

const { join: pathJoin, resolve: resolvePath } = require('node:path');
const { buildSync } = require('esbuild');
const projectRoot = resolvePath(__dirname, '..');
const { outputFiles } = buildSync({
  stdin: {
    contents: [
      "export { renderReviewSettings } from './src/features/review-settings/index.ts';",
      "export { setLocale } from './src/core/i18n.ts';",
      "export { DEFAULT_SETTINGS } from './src/core/settings.ts';",
    ].join('\n'),
    resolveDir: projectRoot,
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
  logLevel: 'silent',
});
const uiModule = { exports: {} };
new Function('module', 'exports', 'require', outputFiles[0].text)(
  uiModule,
  uiModule.exports,
  require,
);
const { DEFAULT_SETTINGS: UI_DEFAULTS, renderReviewSettings, setLocale } = uiModule.exports;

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
        this.className = (this.className ?? '')
          .split(/\s+/)
          .filter(value => value !== name)
          .join(' ');
      },
    };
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
  querySelector(tag) {
    return [...walk(this)].find(el => el.tag === tag) ?? null;
  }
}

function* walk(root) {
  yield root;
  for (const child of root.children) if (child instanceof Element) yield* walk(child);
}

function uiHost(t, responder, deck = null, inherit = false) {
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
  let confirmResult = false;
  let confirmCalls = 0;
  let broke = 0;
  const events = [];
  const state = { result: null, note: '', pendingWeights: null, busy: false };
  const profile = { ...UI_DEFAULTS, fsrsWeights: [0.21, 0.55] };
  const nodes = () => [...walk(screen)];
  const classes = elem => (elem.className ?? '').split(/\s+/);
  globalThis.document = {
    createElement: tag => new Element(tag),
    querySelector(selector) {
      const name = selector.split(' ').at(-1).slice(1);
      return nodes().find(el => classes(el).includes(name)) ?? null;
    },
  };
  globalThis.window = {
    confirm: () => {
      confirmCalls++;
      return confirmResult;
    },
    reading: {
      request(action, payload) {
        events.push({ action, payload });
        return Promise.resolve(responder(action, payload));
      },
    },
  };
  const section = name => {
    group = new Element('section');
    group.heading = name;
    screen.append(group);
    return group;
  };
  let commits = 0;
  const rerender = () => {
    screen = new Element('settings');
    group = screen;
    renderReviewSettings(state, {
      deck,
      inherit,
      profile,
      container: () => group,
      section,
      hint: text => group.append(text),
      field: () => {},
      limitField: () => {},
      collect: () => {},
      commit: async () => { commits++; },
      rerender,
      breakInherit: () => {
        broke++;
      },
    });
  };
  rerender();
  return {
    state,
    events,
    profile,
    get commits() { return commits; },
    get broke() {
      return broke;
    },
    get confirmCalls() {
      return confirmCalls;
    },
    setConfirm(value) {
      confirmResult = value;
    },
    get text() {
      return screen.textContent;
    },
    get textarea() {
      return nodes().find(el => el.tag === 'textarea');
    },
    button: label => nodes().find(el => el.tag === 'button' && el.textContent === label),
    async settled() {
      for (let i = 0; i < 20 && state.busy; i++) await new Promise(done => setImmediate(done));
      assert.equal(state.busy, false);
    },
  };
}

const baseResult = {
  weights: [0.42, 0.57],
  reviewCount: 320,
  trainingItemCount: 350,
  cardCount: 32,
  durationMs: 210,
  evaluation: null,
  currentEvaluation: null,
  comparison: {
    method: 'same-training-samples',
    status: 'compared',
    sampleCount: 350,
    current: { logLoss: 0.5, rmseBins: 0.2 },
    candidate: { logLoss: 0.4, rmseBins: 0.15 },
  },
};

test('单牌组健康检查未通过：显示告警，取消二次确认不填入，确认后才应用', async t => {
  const failedResult = {
    ...baseResult,
    assessment: {
      modelVersion: 'FSRS-6',
      trainingItemCount: 350,
      healthStatus: 'failed',
      healthChecked: true,
      candidateLogLoss: 0.6,
      baselineLogLoss: 0.4,
      fitImproved: true,
      eligibility: 'confirm-required',
      reason: 'health-failed',
    },
  };
  const h = uiHost(t, () => failedResult, { folderId: 'deck-1' }, true);
  h.button('一键优化本牌组参数').onclick();
  await h.settled();
  assert.match(h.text, /健康检查未通过/);
  h.setConfirm(false);
  h.button('应用优化参数').onclick();
  assert.equal(h.state.pendingWeights, null);
  assert.equal(h.broke, 0);
  assert.match(h.text, /已取消应用/);
  assert.equal(h.confirmCalls, 1);
  assert.equal(h.commits, 0);
  h.setConfirm(true);
  h.button('应用优化参数').onclick();
  assert.equal(h.textarea.value, '0.42, 0.57');
  assert.equal(h.broke, 1);
  assert.equal(h.confirmCalls, 2);
  assert.equal(h.commits, 1);
});

test('单牌组拟合未改善：不弹确认也不填入候选参数', async t => {
  const blockedResult = {
    ...baseResult,
    assessment: {
      modelVersion: 'FSRS-6',
      trainingItemCount: 100,
      healthStatus: 'skipped-low-samples',
      healthChecked: false,
      candidateLogLoss: null,
      baselineLogLoss: null,
      fitImproved: false,
      eligibility: 'blocked',
      reason: 'no-improvement',
    },
  };
  const h = uiHost(t, () => blockedResult, { folderId: 'deck-2' }, true);
  h.button('一键优化本牌组参数').onclick();
  await h.settled();
  h.button('应用优化参数').onclick();
  assert.equal(h.state.pendingWeights, null);
  assert.equal(h.textarea.value, '0.21, 0.55');
  assert.equal(h.broke, 0);
  assert.equal(h.confirmCalls, 0);
  assert.match(h.text, /拟合未改善/);
});

test('一键层级优化全部：先全局默认再自顶向下逐组请求，跳过组逐项标出', async t => {
  const rows = [
    { folderId: null, title: '全局默认', status: 'applied', reason: '健康检查通过' },
    { folderId: 'root', title: 'root', status: 'applied', reason: '样本不足，未进行健康检查' },
    { folderId: 'parent', title: 'parent', status: 'skipped', reason: '健康检查未通过，批量自动跳过' },
  ];
  let cursor = 0;
  const h = uiHost(t, (action, payload) => {
    if (payload.action === 'step') cursor++;
    return {
      phase: payload.action === 'status' ? 'idle' : cursor === rows.length ? 'done' : 'running',
      enabled: true,
      token: payload.action === 'status' ? '' : String(cursor),
      total: rows.length,
      nextTitle: rows[cursor]?.title ?? '',
      results: rows.slice(0, cursor),
    };
  });
  h.setConfirm(true);
  h.button('一键层级优化全部').onclick();
  await h.settled();
  assert.deepEqual(
    h.events.map(event => [event.action, event.payload]),
    [
      ['optimizeBatch', { action: 'status' }],
      ['optimizeBatch', { action: 'start', token: '' }],
      ['optimizeBatch', { action: 'step', token: '0' }],
      ['optimizeBatch', { action: 'step', token: '1' }],
      ['optimizeBatch', { action: 'step', token: '2' }],
    ],
  );
  assert.match(h.text, /全局默认.*root.*parent/s);
  assert.match(h.text, /2\/3/);
  assert.match(h.text, /跳过 1/);
  assert.match(h.text, /健康检查未通过/);
  assert.match(h.text, /样本不足，未进行健康检查/);
});
