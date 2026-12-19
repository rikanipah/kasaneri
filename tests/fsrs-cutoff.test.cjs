/** 优化按有效配置过滤学习日，完整历史与常规统计不随之裁剪。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { Worker } = require('node:worker_threads');
const {
  DatabaseClient,
  Repository,
  StudyService,
  listOptimizationDecks,
  optimizationGlobalSummary,
  optimizationFingerprint,
  optimizeParameters,
  retentionReport,
} = require('../dist/storage-test.cjs');

async function fixture(t, at) {
  const dir = mkdtempSync(join(tmpdir(), 'fsrs-day-'));
  const db = new Repository(dir);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const folder = db.create({ kind: 'folder', title: '目录' }).node;
  const parent = db.zones.createContainer('review', 'Parent', null);
  const child = db.zones.createContainer('review', 'Child', parent);
  const s = await StudyService.create(db);
  const card = db.create({ kind: 'cloze', parentId: folder.id, title: 'Q' }).node;
  db.save({ id: card.id, revision: 0, content: 'Q', answer: 'A' });
  s.register(card.id);
  db.zones.moveCards('review', [card.id], child);
  const write = db.query(
    'INSERT INTO review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details) VALUES(?,?,?,?,?,?,?,?)',
  );
  const dates = [at - 1000, at, at + 3600000 - 1000, at + 3600000, at + 4 * 3600000 - 1000, at + 4 * 3600000];
  for (let day = 1; day <= 60; day++) dates.push(at + day * 86400000);
  dates.forEach((time, i) =>
    write.run(
      'log:' + i,
      card.id,
      time,
      3,
      'fixture',
      JSON.stringify({ state: i < 8 ? 0 : 2, lastReviewAt: new Date(time - 86400000).toISOString() }),
      'null',
      '{}',
    ),
  );
  const input = { folderId: parent, modelVersion: 'FSRS-6', enableShortTerm: true, currentWeights: null };
  return { dir, db, parent, child, input, folder, study: s };
}
test('指定时区、固定偏移、零点、自定义日切及无效日期', async t => {
  const at = Date.parse('2026-12-14T20:00:00Z');
  const { db, input } = await fixture(t, at);
  const count = async (timezone, nextDayStartsAt, ignoreRevlogsBefore = '2026-12-15') =>
    (await optimizeParameters(db, { ...input, timezone, nextDayStartsAt, ignoreRevlogsBefore })).reviewCount;
  assert.equal(await count('Asia/Shanghai', 4), 65);
  assert.equal(await count(480, 4), 65);
  assert.equal(await count('Asia/Shanghai', 5), 63);
  assert.equal(await count('UTC', 0), 61);
  assert.equal(await count('Asia/Shanghai', 4, at), 65);
  for (const value of ['2027-02-29', '2027-04-31', 'bad', '']) assert.equal(await count('Asia/Shanghai', 4, value), 66);
});
test('Worker 单组、批量、父子继承、全局及列表按保存的日切过滤', { timeout: 60000 }, async t => {
  const at = new Date(2026, 11, 15, 4).getTime();
  const { db, dir, parent, child, input } = await fixture(t, at);
  const client = new DatabaseClient(
    new Worker(resolve('dist/worker.cjs'), { workerData: { libraryDir: dir, locale: 'en' } }),
    () => {},
  );
  try {
    await client.ready;
    const cfg = await client.request('configGet');
    const save = (hour, date) =>
      client.request('configSave', {
        settings: {
          ...cfg.settings,
          dayStartHour: hour,
          ignoreRevlogsBefore: date,
          fsrsVersion: 'FSRS-6',
          fsrsWeights: [],
          rescheduleOnChange: false,
        },
        shortcuts: cfg.shortcuts,
      });
    const preview = folderId =>
      client.request('optimizeDeck', {
        ...input,
        folderId,
        ignoreRevlogsBefore: '2099-01-01',
        nextDayStartsAt: 0,
        timezone: 0,
      });
    const batch = folderId => client.request('optimizeDeckApply', { folderId });
    const list = async () => new Map((await client.request('optimizeDeckList')).map(x => [x.folderId, x.count]));
    await save(4, '2026-12-15');
    assert.equal((await preview(parent)).reviewCount, 65);
    assert.equal((await batch(child)).reviewCount, 65);
    await save(5, '2026-12-15');
    assert.equal((await preview(null)).reviewCount, 63);
    assert.equal((await batch(parent)).reviewCount, 63);
    const before = await list();
    for (const id of [null, parent, child]) assert.equal(before.get(id), 63);
    await client.request('deckConfigSave', { folderId: parent, overrides: { ignoreRevlogsBefore: '2026-12-16' } });
    assert.equal((await preview(child)).reviewCount, 59);
    assert.equal((await batch(parent)).reviewCount, 59);
    await client.request('deckConfigSave', { folderId: child, overrides: { ignoreRevlogsBefore: '' } });
    const after = await list();
    assert.equal(after.get(parent), 59);
    assert.equal(after.get(child), 66);
    assert.equal(after.get(null), 63);
    assert.equal((await preview(child)).reviewCount, 66);
    assert.equal(retentionReport(db).overall.total, 66);
    assert.equal(db.query('SELECT count(*) n FROM review_log').get().n, 66);
  } finally {
    await client.close();
  }
});
for (const [date, utc, hour] of [
  ['2026-03-08', '2026-03-08T07:00:00Z', 2],
  ['2026-03-08', '2026-03-08T08:00:00Z', 4],
  ['2026-11-01', '2026-11-01T05:00:00Z', 1],
  ['2026-11-01', '2026-11-01T09:00:00Z', 4],
]) {
  test('纽约学习日跨夏令时 ' + date + ' ' + hour, async t => {
    const { db, input } = await fixture(t, Date.parse(utc));
    const result = await optimizeParameters(db, {
      ...input,
      timezone: 'America/New_York',
      nextDayStartsAt: hour,
      ignoreRevlogsBefore: date,
    });
    assert.equal(result.reviewCount, 65);
  });
}

test('训练与统计在只读库中执行，单卡与多卡的语句执行次数相同', async t => {
  const { StatementSync } = require('node:sqlite');
  const at = Date.parse('2026-12-14T20:00:00Z');
  for (const cards of [1, 4]) {
    const { db, parent, child, input, folder, study } = await fixture(t, at);
    for (let i = 1; i < cards; i++) {
      const card = db.create({ kind: 'cloze', parentId: folder.id, title: 'Q' + i }).node;
      study.register(card.id);
      db.zones.moveCards('review', [card.id], child);
      db.query(`INSERT INTO review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details)
        SELECT ? || event_id,?,reviewed_at,rating,algorithm_version,before_state,after_state,details
        FROM review_log WHERE event_id LIKE 'log:%'`).run(i + ':', card.id);
    }
    const expected = 66 * cards;
    const changes = () => db.query('SELECT total_changes() AS n').get().n;
    const before = changes();
    db.db.exec('PRAGMA query_only=ON');
    try {
      assert.throws(() => db.query("UPDATE review_log SET rating=1 WHERE event_id='log:0'").run(), { errcode: 8 });
      // 在语句执行处计数，复用同一条预编译语句的逐卡查询也会被发现。
      const calls = [];
      const methods = ['all', 'iterate', 'get', 'run'].map(method => {
        const execute = StatementSync.prototype[method];
        return t.mock.method(StatementSync.prototype, method, function (...args) {
          calls.push(method);
          return execute.apply(this, args);
        });
      });
      try {
        const check = (...sequence) => assert.deepEqual(calls.splice(0), sequence);
        assert.equal(optimizationGlobalSummary(db).count, expected);
        check('all');
        assert.equal(listOptimizationDecks(db).find(row => row.folderId === parent).count, expected);
        check('all', 'all');
        assert.equal(listOptimizationDecks(db, () => at).find(row => row.folderId === child).count, expected - cards);
        check('iterate', 'all', 'all');
        assert.match(optimizationFingerprint(db, input), /^[a-f0-9]{64}$/);
        check('iterate');
        const candidate = await optimizeParameters(db, input);
        assert.equal(candidate.reviewCount, expected);
        assert.equal(candidate.cardCount, cards);
        check('iterate');
        assert.equal(retentionReport(db, { folderId: parent }).overall.total, expected);
        check('all');
        await assert.rejects(optimizeParameters(db, { ...input, maxRows: 8 }), /可用复习记录太少|too few/i);
        check('iterate');
      } finally {
        for (const method of methods) method.mock.restore();
      }
      assert.equal(db.query('PRAGMA query_only').get().query_only, 1);
      assert.equal(changes(), before);
    } finally {
      db.db.exec('PRAGMA query_only=OFF');
    }
  }
});
