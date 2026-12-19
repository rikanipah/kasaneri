/** Anki 26.11 双事件对照。仅验证两次评分同在首秒或都在首秒之后的已对齐场景。 */
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { DEFAULT_SETTINGS, optimizationFingerprint, optimizationGlobalSummary, optimizeParameters } =
  require('../dist/storage-test.cjs');

const day = 86400000;

function fixture(t, start, first, last) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE nodes(id TEXT PRIMARY KEY, kind TEXT, deleted_at INTEGER);
    CREATE TABLE review_decks(id TEXT PRIMARY KEY, deleted_at INTEGER);
    CREATE TABLE review_cards(node_id TEXT PRIMARY KEY, review_deck_id TEXT);
    CREATE TABLE review_log(event_id TEXT PRIMARY KEY,node_id TEXT,reviewed_at INTEGER,rating INTEGER,
      before_state TEXT,details TEXT,undone_at INTEGER);
    INSERT INTO review_decks VALUES ('deck',NULL);
  `);
  const add = db.prepare("INSERT INTO review_log VALUES(?,?,?,?,'null',?,NULL)");
  for (let i = 0; i < 26; i++) {
    const node = String(i);
    db.prepare("INSERT INTO nodes VALUES(?,'cloze',NULL)").run(node);
    db.prepare("INSERT INTO review_cards VALUES(?,'deck')").run(node);
    // 25 张控制卡形成 225 个跨日训练项，足够用原生组件对比当前与候选参数。
    const times = i ? Array.from({ length: 10 }, (_, j) => start + (j + 40) * day + i * 60000) : [first, last];
    for (const [j, id] of times.entries()) {
      const ease = i && j ? 1 + ((i + j) % 4) : 3;
      const anki = { id, cid: 1700000000000 + i, ease, type: j ? 1 : 0, factor: 2500, time: 1200 };
      add.run(node + '-' + j, node, id, ease, JSON.stringify({ anki }));
    }
  }
  db.exec('PRAGMA query_only=ON');
  return { query: sql => db.prepare(sql) };
}

for (const hour of [0, 4, 7, 23]) {
  for (const [label, left, right, nativeItems] of [
    ['连续两天的第 999 毫秒', -day + 999, 999, 1],
    ['同一天的第 1001 与 2000 毫秒', 1001, 2000, 0],
  ]) {
    test(hour + ' 点日切，' + label + '的训练项、截止和同批评分一致', async t => {
      const start = Date.UTC(2026, 0, 1, hour - 8);
      const first = start + left;
      const repo = fixture(t, start, first, start + right);
      const input = {
        folderId: null, modelVersion: 'FSRS-6', enableShortTerm: true, currentWeights: null,
        timezone: 'Asia/Shanghai', nextDayStartsAt: hour, ignoreRevlogsBefore: first - 100,
        comparisonProfile: { ...DEFAULT_SETTINGS, fsrsVersion: 'FSRS-6', fsrsWeights: [], enableShortTerm: true },
      };
      const fingerprint = optimizationFingerprint(repo, input);
      assert.equal(optimizationGlobalSummary(repo, first).count, 252);
      assert.equal(optimizationGlobalSummary(repo, first + 1).count, 251);
      for (const [options, reviews, cards, items] of [
        [input, 252, 26, 225 + nativeItems],
        [{ ...input, ignoreRevlogsBefore: first }, 252, 26, 225 + nativeItems],
        [{ ...input, ignoreRevlogsBefore: first + 1 }, 251, 26, 225],
        [{ ...input, maxRows: 250 }, 250, 25, 225],
      ]) {
        const result = await optimizeParameters(repo, options);
        assert.equal(result.reviewCount, reviews);
        assert.equal(result.cardCount, cards);
        assert.equal(result.trainingItemCount, items);
        assert.equal(result.comparison.status, 'compared');
        assert.equal(result.comparison.sampleCount, items);
        assert.equal(result.assessment.trainingItemCount, items);
        if (reviews < 252) assert.notEqual(optimizationFingerprint(repo, options), fingerprint);
      }
      assert.equal(optimizationFingerprint(repo, input), fingerprint);
    });
  }
}
