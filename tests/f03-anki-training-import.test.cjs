const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const Module = require('node:module');
const { openLibraryV48, importAnkiExport, optimizationGlobalSummary, optimizeParameters } =
  require('../dist/storage-test.cjs');

const day = 86400000;
const cutoff = Date.parse('2026-01-01T04:00:00+08:00');
const modes = ['control', 'prior-learning', 'prior-review', 'prior-learning-only', 'normal-manual',
  'normal-reschedule', 'positive-manual', 'positive-reschedule', 'filtered-zero', 'reset-after'];

async function imported(t, reverse = false) {
  const root = mkdtempSync(join(tmpdir(), 'kn-anki-training-'));
  const media = join(root, 'media');
  mkdirSync(media);
  let db;
  t.after(() => {
    db?.close();
    rmSync(root, { recursive: true, force: true });
  });
  const cards = [], logs = [];
  for (const [i, name] of modes.entries()) {
    const cid = 1700000000000 + i;
    const base = cutoff + i * 60000;
    function add(id, type, ease = 3, factor = 2500) {
      logs.push({ id, cid, type, ease, factor, time: 1200, ivl: 1, lastIvl: 1 });
    }
    if (['prior-learning', 'prior-learning-only', 'reset-after'].includes(name)) add(cutoff - i, 0);
    if (name === 'prior-review') add(cutoff - i, 1);
    if (name === 'reset-after') add(cutoff + 1, 4, 0, 0);
    for (let j = 0; j < 10; j++) {
      add(base + j * j * day, j || name === 'prior-learning-only' ? 1 : 0, j ? 1 + (i + j) % 4 : 3);
    }
    if (name.endsWith('manual')) add(base + 91 * day, 4, name.startsWith('positive') ? 3 : 0);
    if (name.endsWith('reschedule')) add(base + 92 * day, 5, name.startsWith('positive') ? 3 : 0);
    if (name === 'filtered-zero') add(base + 90 * day, 3, 1, 0);
    const card = { id: cid, nid: i + 1, mid: 3, did: 100, ord: 0, mod: cutoff / 1000,
      type: 2, queue: 2, due: 99, ivl: 1, reps: 10, lapses: 0, left: 0, data: '{}' };
    if (reverse && i === 0) card.data = JSON.stringify({ lrt: 1700000000 });
    if (reverse && i === 1) Object.assign(card, { type: 0, queue: 0, ivl: 0 });
    cards.push({ card, noteId: card.nid, modelId: 3, title: name, question: name, answer: 'A',
      memory: { stability: 4, difficulty: 6 }, fields: { Front: name, Back: 'A' }, tags: [],
      rawQuestion: name, rawAnswer: 'A' });
  }
  const save = (file, data) => writeFileSync(join(root, file), JSON.stringify(data));
  save('objects.json', { collectionCreatedAt: 1, profile: 'synthetic', today: 100,
    dayCutoff: (cutoff + day * 100) / 1000, decks: [{ id: 100, name: '试验', conf: 1 }],
    deckConfigs: [{ id: 1, desiredRetention: 0.9, new: { delays: [1, 10] }, lapse: { delays: [10] } }], models: [] });
  save('manifest.json', { cards: cards.length, reviews: logs.length, mediaNames: [], reconstructedMemoryStates: 0 });
  const lines = data => data.map(row => JSON.stringify(row)).join('\n') + '\n';
  writeFileSync(join(root, 'cards.jsonl'), lines(cards));
  writeFileSync(join(root, 'reviews.jsonl'), lines(reverse ? logs.slice().reverse() : logs));
  db = (await openLibraryV48(join(root, 'lib'), join(root, 'backup'), cutoff + day * 100)).repository;
  const report = importAnkiExport(db, root, media);
  assert.equal(report.cards, modes.length);
  assert.equal(report.linkedHistory, logs.length);
  const original = () => db.query('SELECT raw FROM anki_review_log ORDER BY reviewed_at')
    .all().map(row => JSON.parse(row.raw));
  const check = () => assert.deepEqual(original(), logs.slice().sort((a, b) => a.id - b.id));
  check();
  return { db, check };
}

test('Anki 导入按本地学习日逐条截断，原生训练不接收手动和预览操作', async t => {
  const { db, check } = await imported(t);
  assert.equal(optimizationGlobalSummary(db, cutoff).count, 100);
  assert.equal(optimizationGlobalSummary(db, 0).count, 104);
  const original = Module.createRequire;
  const counts = [];
  Module.createRequire = file => name => {
    const binding = original(file)(name);
    if (name !== '@open-spaced-repetition/binding') return binding;
    return { ...binding, convertCsvToFsrsItemsWithCardIds(bytes, ...params) {
      const [header, ...rows] = new TextDecoder().decode(bytes).split('\n');
      assert.equal(rows.length, 80);
      for (let i = 0; i < modes.length; i++) {
        const times = Array.from({ length: 10 }, (_, j) => cutoff + i * 60000 + j * j * day);
        const expected = ['prior-learning', 'prior-learning-only'].includes(modes[i]) ? [] : times.map(time => time - 1000);
        const selected = rows.filter(row => expected.includes(Number(row.split(',')[1])));
        assert.deepEqual(selected.map(row => Number(row.split(',')[1])).sort((a, b) => a - b), expected);
        const one = new TextEncoder().encode([header, ...selected].join('\n'));
        counts.push(binding.convertCsvToFsrsItemsWithCardIds(one, ...params).items.length);
      }
      return binding.convertCsvToFsrsItemsWithCardIds(bytes, ...params);
    }};
  };
  try {
    const result = await optimizeParameters(db, { folderId: null, modelVersion: 'FSRS-6', currentWeights: null,
      enableShortTerm: true, timezone: 'Asia/Shanghai', nextDayStartsAt: 4, ignoreRevlogsBefore: '2026-01-01' });
    assert.equal(result.reviewCount, 100);
    assert.equal(result.cardCount, 8);
    assert.deepEqual(counts, [9, 0, 9, 0, 9, 9, 9, 9, 9, 9]);
    assert.equal(result.trainingItemCount, counts.reduce((a, b) => a + b, 0));
  } finally {
    Module.createRequire = original;
  }
  check();
});

test('Anki 卡未提供 lrt 时，不用手动改期和无评分预览推迟最后评分时间', async t => {
  const { db, check } = await imported(t);
  const latest = modes.map((_, i) => {
    const row = db.query('SELECT state FROM review_cards JOIN external_links USING(node_id) WHERE external_id=?').get('card:' + (1700000000000 + i));
    return (Date.parse(JSON.parse(row.state).lastReviewAt) - cutoff - i * 60000) / day;
  });
  assert.deepEqual(latest, modes.map(() => 81));
  check();
});

test('直接读取 Anki 集合时保护明确的 lrt，缺失时只用最后一次有效评分', async t => {
  const { DatabaseSync } = require('node:sqlite');
  const { importAnkiSource } = require('../dist/storage-test.cjs');
  const root = mkdtempSync(join(tmpdir(), 'kn-anki-collection-'));
  let db;
  t.after(() => {
    db?.close();
    rmSync(root, { recursive: true, force: true });
  });
  const src = new DatabaseSync(join(root, 'collection.anki2'));
  try {
    src.exec(`
      CREATE TABLE col(crt,models,decks,dconf);
      CREATE TABLE notes(id,guid,mid,mod,usn,tags,flds,sfld,csum,flags,data);
      CREATE TABLE cards(id,nid,did,ord,mod,type,queue,due,ivl,factor,reps,lapses,left,odue,odid,data);
      CREATE TABLE revlog(id,cid,ease,ivl,lastIvl,factor,time,type);
    `);
    src.prepare('INSERT INTO col VALUES(?,?,?,?)').run(1700000000,
      JSON.stringify({ 1: { id: 1, name: 'Basic', type: 0, flds: [{ name: 'Q' }, { name: 'A' }],
        tmpls: [{ qfmt: '{{Q}}', afmt: '{{A}}' }] } }),
      JSON.stringify({ 2: { id: 2, name: '测试', conf: 1 } }),
      JSON.stringify({ 1: { id: 1, desiredRetention: 0.9 } }));
    for (let i = 1; i <= 3; i++) {
      src.prepare("INSERT INTO notes VALUES(?,'n',1,1700000000,0,'',?,'Q',0,0,'')").run(i, 'Q' + i + '\x1fA');
      src.prepare('INSERT INTO cards VALUES(?,?,2,0,1700000000,2,2,12,15,2500,3,0,0,0,0,?)')
        .run(i, i, JSON.stringify({ s: 9, d: 5, ...(i === 3 ? { lrt: 1700000000 } : {}) }));
      const log = src.prepare('INSERT INTO revlog VALUES(?,?,3,1,1,?,1000,?)');
      log.run(cutoff + i, i, 2500, 1);
      log.run(cutoff + day + i, i, i === 2 ? 0 : 2500, i === 2 ? 3 : 5);
    }
  } finally {
    src.close();
  }
  db = (await openLibraryV48(join(root, 'lib'), join(root, 'backup'), cutoff + 10 * day)).repository;
  assert.equal(importAnkiSource(db, root).cards, 3);
  const times = db.query('SELECT state FROM review_cards').all().map(r => Date.parse(JSON.parse(r.state).lastReviewAt));
  assert.deepEqual(times.sort((a, b) => a - b), [1700000000000, cutoff + 1, cutoff + 2]);
  assert.equal(db.query('SELECT COUNT(*) n FROM anki_review_log').get().n, 6);
});

test('倒序 JSONL 按评分时间取最新值，保留明确 lrt、重置后的新卡状态和全部原始事件', async t => {
  const { db, check } = await imported(t, true);
  for (let i = 0; i < modes.length; i++) {
    const row = db.query('SELECT state FROM review_cards JOIN external_links USING(node_id) WHERE external_id=?').get('card:' + (1700000000000 + i));
    const actual = JSON.parse(row.state).lastReviewAt;
    const expected = i === 0 ? 1700000000000 : cutoff + i * 60000 + 81 * day;
    assert.equal(actual, i === 1 ? null : new Date(expected).toISOString(), modes[i]);
  }
  check();
});
