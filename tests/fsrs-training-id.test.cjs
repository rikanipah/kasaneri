// FSRS-6 / FSRS-7：真实原生训练只用临时编号，合库和导入不会漏样或串卡。
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const Module = require('node:module');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { listOptimizationDecks, optimizeParameters } = require('../dist/storage-test.cjs');

const library = '@open-spaced-repetition/binding';
const cardCount = 112;
const day = 86_400_000;
const start = Date.UTC(2025, 0, 1, 10);
const terminal = [0, 1, 4, 7, 15, 30];
const variants = {
  short: index => String(1001 + index),
  long: index =>
    ['100', '0100', '00100', '9223372036854775807', '9223372036854775808', '9007199254740992', '9007199254740993'][index] ??
    '17972329500000000000000' + String(cardCount - index),
  foreign: index => '导入-' + String(cardCount - index).padStart(3, '0'),
  merged: index => 'mc_' + (cardCount - index).toString(16).padStart(16, '0'),
  mixed: index =>
    [String(1001 + index), '821a9f3c_' + index, '830deadb_' + index, 'card-alpha-' + index, 'mc_' + index][index % 5],
};

function digest(text) {
  return createHash('sha256').update(text).digest('hex');
}

function fixture(format, shaped = { reverse: false }) {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE nodes(id TEXT PRIMARY KEY, kind TEXT, deleted_at INTEGER);
    CREATE TABLE review_decks(id TEXT PRIMARY KEY, title TEXT, deleted_at INTEGER);
    CREATE TABLE review_cards(node_id TEXT PRIMARY KEY, review_deck_id TEXT, due_at INTEGER);
    CREATE TABLE review_log(
      event_id TEXT PRIMARY KEY, node_id TEXT, reviewed_at INTEGER, rating INTEGER, before_state TEXT, details TEXT, undone_at INTEGER
    );
    CREATE TABLE study_operations(event_id TEXT PRIMARY KEY, node_id TEXT, action TEXT);
    INSERT INTO review_decks VALUES ('valid','Synthetic',NULL),('deleted','Removed',1);
  `);
  const node = db.prepare('INSERT INTO nodes VALUES (?,?,?)');
  const card = db.prepare('INSERT INTO review_cards VALUES (?,?,?)');
  const log = db.prepare('INSERT INTO review_log VALUES (?,?,?,?,?,?,?)');
  const rows = [];
  for (let index = 0; index < cardCount; index++) {
    const id = format(index);
    node.run(id, 'cloze', null);
    card.run(id, 'valid', start + (56 + index) * day);
    for (const [step, elapsed] of terminal.entries()) {
      const time = start + elapsed * day + (step === 0 ? 0 : (index % 7) * 13);
      const kind = step === 0 ? 0 : 1;
      const rating = 2 + ((index + step * 2) % 3);
      const state = index % 2 ? 'null' : JSON.stringify({ state: step === 0 ? 'Learning' : 'Review' });
      const details = JSON.stringify({ anki: { type: kind, time: 1620 + 20 * (index + step) } });
      const event = String(step).padStart(2, '0') + '_' + String(cardCount - index).padStart(4, '0');
      rows.push([event, id, time, rating, state, details, null]);
    }
  }
  for (const row of shaped.reverse ? rows.toReversed() : rows) log.run(...row);
  const first = format(0);
  const bad = (name, id, r, details, undone = null, time = start + 3 * day) =>
    log.run(name, id, time, r, '{"state":"Review"}', JSON.stringify(details), undone);
  bad('undone', first, 3, {}, 2);
  bad('anki-type-4', first, 3, { anki: { type: 4 } });
  bad('anki-type-5', first, 3, { anki: { type: 5 } });
  bad('anki-filter-0', first, 3, { anki: { type: 3, factor: 0 } });
  bad('rating-0', first, 0, {});
  bad('rating-5', first, 5, {});
  bad('time-fraction', first, 3, {}, null, start + .5);
  bad('time-too-large', first, 3, {}, null, 8640000000000001);
  bad('string-type', first, 3, { anki: { type: '4' } });
  bad('filtered-string', first, 3, { anki: { type: '3', factor: '0' } });
  bad('', first, 3, {});
  log.run('fraction-state', first, start, 3, '{"state":2.5}', '{}', null);
  log.run('bad-state', first, start, 3, '{invalid', '{}', null);
  log.run('bad-details', first, start, 3, '{}', '{invalid', null);
  bad('time-zero', first, 3, {}, null, 0);
  bad('time-negative', first, 3, {}, null, -1);
  bad('time-infinite', first, 3, {}, null, Infinity);
  for (const [id, kind, removed, deck] of [
    ['999001', 'cloze', 1, 'valid'],
    ['999002', 'topic', null, 'valid'],
    ['999003', 'cloze', null, 'deleted'],
    ['', 'cloze', null, 'valid'],
  ]) {
    node.run(id, kind, removed);
    card.run(id, deck, start);
    bad('invalid-card-' + id, id, 3, {});
  }
  if (shaped.extraLatest)
    log.run('late-review', first, start + 60 * day, 3, '{"state":"Review"}', '{"durationMs":9876}', null);
  db.prepare('INSERT INTO study_operations VALUES (?,?,?),(?,?,?)').run('enroll', first, 'enroll', 'pause', first, 'pause');
  const fingerprint = () =>
    digest(
      JSON.stringify([
        db.prepare('SELECT * FROM nodes ORDER BY id').all(),
        db.prepare('SELECT * FROM review_cards ORDER BY node_id').all(),
        db.prepare('SELECT * FROM review_log ORDER BY event_id').all(),
        db.prepare('SELECT * FROM study_operations ORDER BY event_id').all(),
      ]),
    );
  const previous = fingerprint();
  db.exec('PRAGMA query_only=ON');
  const rowsUsed = { all: 0, iterate: 0 };
  const repository = {
    query(sql) {
      const stmt = db.prepare(sql);
      if (!sql.includes('SELECT l.node_id,l.reviewed_at,l.rating,l.before_state,l.details')) return stmt;
      return {
        all(...args) {
          rowsUsed.all += 1;
          return stmt.all(...args);
        },
        iterate(...args) {
          rowsUsed.iterate += 1;
          return stmt.iterate(...args);
        },
      };
    },
  };
  return {
    repository,
    rowsUsed,
    close() {
      try {
        assert.equal(fingerprint(), previous, '原始卡 ID、评分历史、排程及操作未改变');
      } finally {
        db.close();
      }
    },
  };
}

function observeBinding(context) {
  const original = Module.createRequire;
  const captures = [];
  context.mock.method(Module, 'createRequire', filename => {
    const load = original(filename);
    return name => {
      const native = load(name);
      if (name !== library) return native;
      return {
        ...native,
        convertCsvToFsrsItemsWithCardIds(bytes, dayStart, timezone, modelVersion) {
          const result = native.convertCsvToFsrsItemsWithCardIds(bytes, dayStart, timezone, modelVersion);
          const csv = new TextDecoder().decode(bytes);
          captures.push({
            csv,
            modelVersion,
            cardIds: result.cardIds,
            items: result.items.map(item => item.reviews.map(review => [review.rating, review.deltaT])),
          });
          return result;
        },
      };
    };
  });
  return captures;
}

function train(repository, modelVersion, overrides = {}) {
  return optimizeParameters(repository, {
    folderId: 'valid',
    includeDescendants: false,
    modelVersion,
    enableShortTerm: true,
    currentWeights: null,
    timezone: 'Asia/Shanghai',
    nextDayStartsAt: 4,
    ...overrides,
  });
}

test('同毫秒首评 112 张、560 项跨批次：改 ID 或插入顺序，两种原生模型输入逐项不变', async context => {
  const captures = observeBinding(context);
  for (const modelVersion of ['FSRS-6', 'FSRS-7']) {
    await context.test(modelVersion, async subtest => {
      let first;
      const queryPlans = [];
      for (const name of ['short', 'merged', 'long', 'foreign', 'mixed', 'merged']) {
        const synthetic = fixture(variants[name], { reverse: name !== 'short' });
        try {
          const decks = listOptimizationDecks(synthetic.repository);
          assert.deepEqual(decks.map(row => [row.folderId, row.count]), [['valid', 672]], name + ' 枚举训练范围');
          const before = captures.length;
          const result = await train(synthetic.repository, modelVersion);
          assert.equal(captures.length, before + 1, '真实原生转换调用');
          const trace = captures.at(-1);
          assert.equal(trace.modelVersion, modelVersion);
          assert.deepEqual([result.cardCount, result.reviewCount, result.trainingItemCount], [112, 672, 560], name);
          assert.equal(result.weights.length, modelVersion === 'FSRS-6' ? 21 : 34);
          assert.ok(result.weights.every(Number.isFinite));
          const groups = new Map();
          for (const id of trace.cardIds) groups.set(id, (groups.get(id) ?? 0) + 1);
          assert.equal(groups.size, 112, '不同原始卡不得串成一组');
          assert.ok([...groups.values()].every(count => count === 5), '每卡独立 5 条训练样本');
          assert.equal(trace.items.length, trace.cardIds.length);
          assert.equal(trace.items.every(item => item.length >= 2), true);
          const { durationMs, ...resultStable } = result;
          assert.ok(durationMs >= 0);
          const stable = { trace, resultStable };
          if (!first) first = stable;
          else {
            assert.equal(trace.csv, first.trace.csv, name + ' 原生 CSV 输入逐字节等同');
            assert.deepEqual(trace.cardIds, first.trace.cardIds, name + ' 原生卡组与顺序逐项等同');
            assert.deepEqual(trace.items, first.trace.items, name + ' 原生评分/间隔序列逐项等同');
            assert.deepEqual(resultStable, first.resultStable, name + ' 训练结果逐项等同');
          }
          queryPlans.push(synthetic.rowsUsed);
        } finally {
          synthetic.close();
        }
      }
      assert.deepEqual(queryPlans, Array.from({ length: 6 }, () => ({ all: 0, iterate: 1 })));
      subtest.diagnostic('CSV=' + digest(first.trace.csv) + '; native=' + digest(JSON.stringify(first.trace.items)) +
        '; cardIds=' + digest(JSON.stringify(first.trace.cardIds)) + '; weights=' + digest(JSON.stringify(first.resultStable.weights)));
    });
  }
});

test('49 条仍拒训，且 SQL 只流式读取；不把失效条目或学习操作补进训练', async context => {
  const captures = observeBinding(context);
  const synthetic = fixture(variants.short);
  try {
    await assert.rejects(train(synthetic.repository, 'FSRS-6', { maxRows: 49 }), /至少 50/);
    assert.equal(captures.length, 0, '门槛前不调用原生训练');
    assert.deepEqual(synthetic.rowsUsed, { all: 0, iterate: 1 }, '短样本也沿同一 SQL 流式游标');
  } finally {
    synthetic.close();
  }
});

test('同毫秒按事件定号，只加更晚评价不改老组；限制仍取 SQL 原来的最近评分', async context => {
  const captures = observeBinding(context);
  const readCsv = index => captures[index].csv.split('\n').slice(1).map(line => line.split(','));
  const firstEvents = rows => rows.filter(row => Number(row[1]) === start).map(row => [Number(row[4]), Number(row[0])]);
  const before = fixture(variants.short);
  const after = fixture(variants.short, { reverse: true, extraLatest: true });
  try {
    await train(before.repository, 'FSRS-6');
    await train(after.repository, 'FSRS-6');
    await train(before.repository, 'FSRS-6', { maxRows: 671 });
    const full = readCsv(0);
    const late = readCsv(1);
    const bounded = readCsv(2);
    assert.deepEqual(firstEvents(full).map(([, id]) => id), Array.from({ length: 112 }, (_, i) => 112 - i));
    assert.deepEqual(firstEvents(late), firstEvents(full), '已有组的初始化事件相同，不因最新评价先后换组号');
    assert.equal(late.length, full.length + 1);
    assert.equal(Number(late[0][1]), start + 60 * day);
    assert.equal(Number(late[0][0]), firstEvents(full).find(([duration]) => duration === 1620)[1]);
    assert.deepEqual(bounded.map(row => row.slice(1)), full.slice(0, 671).map(row => row.slice(1)));
    assert.deepEqual(before.rowsUsed, { all: 0, iterate: 2 });
    assert.deepEqual(after.rowsUsed, { all: 0, iterate: 1 });
  } finally {
    before.close();
    after.close();
  }
});
