// 显式同批比较独立于旧健康检测，不会改参数、样本选择或排程。
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const Module = require('node:module');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { Worker } = require('node:worker_threads');
const { DefaultScheduler } = require('ts-fsrs');
const { migrateFSRS6Parameters } = require('ts-fsrs/models/fsrs-6');
const { DatabaseClient, DEFAULT_SETTINGS, optimizeParameters, Repository, StudyService } =
  require('../dist/storage-test.cjs');

const specifier = '@open-spaced-repetition/binding';
const native = require(specifier);
const day = 86_400_000;
const start = Date.UTC(2025, 1, 4, 11, 4, 20, 317);
const cases = ['FSRS-6', 'FSRS-7'];
const inputs = (version, extra = {}) => ({
  folderId: null,
  modelVersion: version,
  currentWeights: null,
  enableShortTerm: true,
  timezone: 'Asia/Shanghai',
  nextDayStartsAt: 4,
  ...extra,
});
const profile = (version, overrides = {}) => ({
  ...DEFAULT_SETTINGS,
  enableShortTerm: true,
  fsrsVersion: version,
  ...overrides,
});

function row(card, step) {
  // 长期样本用 1/4/9/16/25/36/49/64/81 天的跨度，数量并不能代替跨度。
  const at = start + (step === 0 ? (card <= 2 ? 0 : card * 60000) : step * step * day + card * 60000 + step * 8000);
  const rating = step === 0 ? 3 : 1 + ((card + step) % 4);
  const state = JSON.stringify({ state: step === 0 ? 1 : 2 });
  const details = JSON.stringify({ durationMs: 1100 + card * 151 + step });
  const prefix = ['z', 'm', 'a'][card] ?? 'cal-' + String(card - 3).padStart(2, '0');
  const event = prefix + '-' + String(step).padStart(2, '0');
  return { at, rating, state, details, event };
}

function populate(cards, count, cb) {
  for (let index = 0; index < cards; index++) {
    for (let step = 0; step < count; step++) cb(index, step, row(index, step));
  }
}

function fixture(cards = 32, count = 10) {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE nodes(id TEXT PRIMARY KEY,kind TEXT,deleted_at INTEGER);
    CREATE TABLE review_decks(id TEXT PRIMARY KEY,title TEXT,deleted_at INTEGER);
    CREATE TABLE review_cards(node_id TEXT PRIMARY KEY,review_deck_id TEXT,due_at INTEGER);
    CREATE TABLE review_log(
      event_id TEXT PRIMARY KEY, node_id TEXT, reviewed_at INTEGER, rating INTEGER, before_state TEXT, details TEXT, undone_at INTEGER
    );
    INSERT INTO review_decks VALUES ('deck','Synthetic',NULL);
  `);
  const node = db.prepare("INSERT INTO nodes VALUES (?,'cloze',NULL)");
  const card = db.prepare("INSERT INTO review_cards VALUES (?,'deck',?)");
  const log = db.prepare('INSERT INTO review_log VALUES (?,?,?,?,?,?,NULL)');
  populate(cards, count, (index, step, clue) => {
    const id = 'mc_' + index;
    if (!step) {
      node.run(id);
      card.run(id, start + 80 * day);
    }
    log.run(clue.event, id, clue.at, clue.rating, clue.state, clue.details);
  });
  const snapshot = () => JSON.stringify([
    db.prepare('SELECT * FROM nodes ORDER BY id').all(),
    db.prepare('SELECT * FROM review_cards ORDER BY node_id').all(),
    db.prepare('SELECT * FROM review_log ORDER BY event_id').all(),
  ]);
  const initial = snapshot();
  db.exec('PRAGMA query_only=ON');
  return {
    repository: { query: sql => db.prepare(sql) },
    close() {
      try {
        assert.equal(snapshot(), initial);
      } finally {
        db.close();
      }
    },
  };
}

async function effective(input) {
  const scheduler = await DefaultScheduler({
    version: input.fsrsVersion,
    desiredRetention: input.desiredRetention,
    ...(input.fsrsWeights.length
      ? { weights: input.fsrsVersion === 'FSRS-6' ? migrateFSRS6Parameters(input.fsrsWeights) : input.fsrsWeights }
      : {}),
    maximumInterval: input.maximumInterval,
    enableShortTerm: input.enableShortTerm,
    enableFuzz: false,
    learningSteps: input.enableShortTerm ? input.learningSteps : [],
    relearningSteps: input.enableShortTerm ? input.relearningSteps : [],
    allowModelOverride: false,
  });
  return Array.from(scheduler.model.config.weights);
}

function traceBinding(context, overrides = {}) {
  const create = Module.createRequire;
  const trace = { converted: [], scored: [], trained: [], health: [] };
  context.mock.method(Module, 'createRequire', path => {
    const load = create(path);
    return name => {
      const real = load(name);
      if (name !== specifier) return real;
      return {
        ...real,
        convertCsvToFsrsItemsWithCardIds(...args) {
          const result = real.convertCsvToFsrsItemsWithCardIds(...args);
          trace.converted.push(result);
          return result;
        },
        computeParameters(items, options) {
          trace.trained.push({ items, ids: options.cardIds });
          return overrides.train ? overrides.train(options.modelVersion) : real.computeParameters(items, options);
        },
        evaluateWithTimeSeriesSplits(items, options) {
          trace.health.push({ items, ids: options.cardIds });
          return overrides.health ? overrides.health : real.evaluateWithTimeSeriesSplits(items, options);
        },
        FSRSBinding: function (weights) {
          const actual = new real.FSRSBinding(weights);
          return {
            evaluate(items, ids) {
              const call = { items, ids, weights, elapsedMs: 0 };
              trace.scored.push(call);
              const start = performance.now();
              try {
                if (overrides.fail) throw Error('Synthetic native scoring failure');
                if (overrides.nonfinite) return { logLoss: Number.NaN, rmseBins: 0 };
                return actual.evaluate(items, ids);
              } catch (error) {
                call.error = String(error);
                throw error;
              } finally {
                call.elapsedMs = performance.now() - start;
              }
            },
          };
        },
      };
    };
  });
  return trace;
}

function compareIdentity(trace) {
  assert.equal(trace.converted.length, 1, '既有数据只转换一次');
  assert.equal(trace.trained.length, 1, '既有训练只运行一次');
  assert.equal(trace.scored.length, 2, '两边各评分一次');
  for (const call of [...trace.scored, ...trace.trained]) {
    assert.equal(call.items, trace.converted[0].items);
    assert.equal(call.ids, trace.converted[0].cardIds);
  }
}

test('相同的产品默认向量，用真实原生同样本评分，两模型当前和候选均逐项相等', async context => {
  for (const version of cases) {
    await context.test(version, async t => {
      const current = profile(version, { fsrsWeights: [] });
      const weights = await effective(current);
      const trace = traceBinding(t, { train: () => weights });
      const db = fixture();
      try {
        const result = await optimizeParameters(db.repository, inputs(version, { comparisonProfile: current }));
        assert.equal(result.comparison?.status, 'compared', JSON.stringify({ comparison: result.comparison, errors: trace.scored.map(x => x.error) }));
        assert.equal(result.comparison.method, 'same-training-samples');
        assert.equal(result.comparison.sampleCount, result.trainingItemCount);
        assert.equal(result.cardCount, 32);
        compareIdentity(trace);
        assert.deepEqual(trace.scored.map(score => score.weights), [weights, weights]);
        assert.deepEqual(result.comparison.current, result.comparison.candidate);
        assert.ok(Number.isFinite(result.comparison.current.logLoss));
        assert.ok(Number.isFinite(result.comparison.current.rmseBins));
        assert.equal(trace.health.length, 0);
        assert.equal(result.evaluation, null);
        assert.equal(result.currentEvaluation, null);
      } finally { db.close(); }
    });
  }
});

test('真实训练得到不同权重，实际对打同一批；时间切分仍是独立结果', async t => {
  const oldHealth = { logLoss: 0.6, rmseBins: 0.2 };
  const trace = traceBinding(t, { health: oldHealth });
  const db = fixture();
  try {
    const defaultWeights = await effective(profile('FSRS-6'));
    const current = profile('FSRS-6', { fsrsWeights: defaultWeights.slice(0, 17) });
    const result = await optimizeParameters(db.repository, inputs('FSRS-6', {
      comparisonProfile: current,
      evaluate: true,
    }));
    assert.equal(trace.health.length, 1);
    assert.deepEqual(result.evaluation, oldHealth);
    assert.equal(result.currentEvaluation, null);
    assert.equal(result.comparison?.status, 'compared', JSON.stringify({ comparison: result.comparison, errors: trace.scored.map(x => x.error) }));
    compareIdentity(trace);
    assert.deepEqual(trace.scored[0].weights, await effective(current));
    assert.notDeepEqual(trace.scored[0].weights, trace.scored[1].weights);
    assert.notDeepEqual(result.comparison.current, result.comparison.candidate);
    assert.deepEqual(result.comparison.current, new native.FSRSBinding(trace.scored[0].weights).evaluate(
      trace.scored[0].items, trace.scored[0].ids,
    ));
    assert.deepEqual(result.comparison.candidate, new native.FSRSBinding(trace.scored[1].weights).evaluate(
      trace.scored[1].items, trace.scored[1].ids,
    ));
    t.diagnostic('原生评分累计毫秒（不含训练）：' + trace.scored.map(item => item.elapsedMs.toFixed(3)).join('/'));
  } finally { db.close(); }
});

test('未启用时不评分；缺配置、选错模型和无效向量均不冒用旧分数', async t => {
  const trace = traceBinding(t);
  const db = fixture();
  try {
    const plain = await optimizeParameters(db.repository, inputs('FSRS-7'));
    assert.equal(Object.hasOwn(plain, 'comparison'), false);
    for (const [source, reason] of [
      [null, 'current-profile-unavailable'],
      [profile('FSRS-6'), 'model-mismatch'],
      [profile('FSRS-7', { fsrsWeights: [0.1, 0.2] }), 'invalid-weights'],
    ]) {
      const value = await optimizeParameters(db.repository, inputs('FSRS-7', { comparisonProfile: source }));
      assert.deepEqual(value.weights, plain.weights);
      assert.deepEqual(value.comparison, {
        method: 'same-training-samples', sampleCount: plain.trainingItemCount, status: 'not-compared', reason,
      });
    }
    assert.equal(trace.scored.length, 0);
    assert.equal(trace.health.length, 0);
  } finally { db.close(); }
});

test('真实原生小样评分和模拟非有限结果均不丢掉训练结果', async context => {
  for (const [name, cards, steps, override] of [
    ['3 张卡 51 个训练样本：原生评分数据不足', 3, 18, {}],
    ['评分返回非有限数', 32, 7, { nonfinite: true }],
  ]) {
    await context.test(name, async t => {
      const trace = traceBinding(t, override);
      const db = fixture(cards, steps);
      try {
        const result = await optimizeParameters(db.repository, inputs('FSRS-6', {
          comparisonProfile: profile('FSRS-6'),
        }));
        assert.equal(result.trainingItemCount, cards * (steps - 1));
        assert.equal(result.weights.length, 21);
        assert.equal(result.comparison.status, 'not-compared');
        assert.equal(result.comparison.reason, 'evaluation-failed');
        assert.equal(trace.converted.length, 1);
        assert.equal(trace.trained.length, 1);
        assert.equal(trace.scored.length, 1);
        if (cards === 3) {
          assert.match(trace.scored[0].error, /NotEnoughData/i);
          t.diagnostic(trace.scored[0].error);
        }
      } finally { db.close(); }
    });
  }
});

function history(repository) {
  const query = sql => repository.query(sql).all();
  return JSON.stringify([
    query('SELECT * FROM review_cards ORDER BY node_id'),
    query('SELECT * FROM hist.review_log ORDER BY event_id'),
  ]);
}

test('真实 Worker 只读请求：不启用不新增结果，启用取落盘牌组配置且不保存', { timeout: 20000 }, async t => {
  const location = mkdtempSync(join(tmpdir(), 'kasaneri-comparison-synthetic-'));
  t.after(() => {
    assert.equal(resolve(location, '..'), resolve(tmpdir()));
    rmSync(location, { recursive: true, force: true });
  });
  const libraryDir = join(location, 'library');
  let repo = new Repository(libraryDir);
  let deck, before;
  try {
    const folder = repo.create({ kind: 'folder', title: 'Synthetic', content: '' }).node;
    deck = repo.zones.createContainer('review', 'Synthetic FSRS-7');
    const store = await StudyService.create(repo, () => start);
    await store.saveDeckConfig({ folderId: deck, overrides: { fsrsVersion: 'FSRS-7' } });
    const log = repo.query(
      "INSERT INTO hist.review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details) VALUES(?,?,?,?,'fixture',?,'{}',?)",
    );
    const ids = [];
    populate(32, 10, (index, step, clue) => {
      if (!step) {
        const card = repo.create({ kind: 'cloze', parentId: folder.id, title: 'Synthetic ' + index, content: 'Q', answer: 'A' }).node;
        ids[index] = card.id;
        store.register(card.id);
        repo.zones.moveCards('review', [card.id], deck);
        store.setEnabled(card.id, true);
      }
      log.run(clue.event, ids[index], clue.at, clue.rating, clue.state, clue.details);
    });
    before = history(repo);
  } finally { repo.close(); }

  const client = new DatabaseClient(new Worker(resolve('dist/worker.cjs'), { workerData: { libraryDir } }), () => {});
  try {
    await client.ready;
    const deckBefore = await client.request('deckConfig', { folderId: deck });
    const globalBefore = await client.request('configGet');
    assert.equal(deckBefore.effective.fsrsVersion, 'FSRS-7');
    const req = (modelVersion, compareTrainingSamples) => client.request('optimizeDeck', {
      folderId: deck,
      modelVersion,
      enableShortTerm: true,
      currentWeights: null,
      compareTrainingSamples,
    });
    const untouched = await req('FSRS-7', false);
    const compared = await req('FSRS-7', true);
    const unrelated = await req('FSRS-6', true);
    assert.equal(Object.hasOwn(untouched, 'comparison'), false);
    assert.equal(compared.comparison?.status, 'compared', JSON.stringify(compared.comparison) ?? 'missing comparison');
    assert.deepEqual(compared.weights, untouched.weights);
    assert.equal(compared.comparison.sampleCount, untouched.trainingItemCount);
    assert.equal(unrelated.comparison.reason, 'model-mismatch');
    assert.deepEqual(await client.request('deckConfig', { folderId: deck }), deckBefore);
    assert.deepEqual(await client.request('configGet'), globalBefore);
  } finally { await client.close(); }
  repo = new Repository(libraryDir);
  try {
    assert.equal(history(repo), before);
  } finally { repo.close(); }
});
