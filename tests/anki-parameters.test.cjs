const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { Repository, importAnkiExport, importAnkiSource } = require('../dist/storage-test.cjs');

const deck = { id: 42, name: 'Chemistry', conf: 2 };
const preset = { id: 2, desiredRetention: 0.86, fsrsParams6: [], new: { delays: [2, 8] } };
function bundle(repo, dir) {
  const card = { id: 1700000000000, did: 42, mod: 1700000000, type: 0, queue: 0, reps: 0, lapses: 0, ivl: 0 };
  const write = (name, object) => writeFileSync(join(dir, name), JSON.stringify(object));
  write('manifest.json', { cards: 1, reviews: 0, mediaNames: [] });
  write('cards.jsonl', { card, title: 'A', question: 'Q', answer: 'A', tags: [] });
  writeFileSync(join(dir, 'reviews.jsonl'), '');
  return (adopt, config) => {
    write('objects.json', {
      collectionCreatedAt: 1,
      profile: 'fixture',
      decks: [deck],
      deckConfigs: config && [config],
    });
    importAnkiExport(repo, dir, dir, true, adopt);
  };
}
function profile(repo, dir) {
  const path = join(dir, 'collection.anki2');
  const source = new DatabaseSync(path);
  try {
    source.exec(`
      CREATE TABLE col(crt, decks, dconf, models);
      CREATE TABLE notes(id, mid, tags, flds);
      CREATE TABLE cards(id, nid, did, odid, ord, mod, type, queue, due, odue, ivl, factor, reps, lapses, left, data);
      INSERT INTO notes VALUES(1001,1,'','Q');
      INSERT INTO cards VALUES(2001,1001,42,0,0,1700000000,0,0,1,0,0,0,0,0,0,'{}');
    `);
    source.prepare("INSERT INTO col VALUES(1,?,'{}','{}')").run(JSON.stringify({ 42: deck }));
  } finally {
    source.close();
  }
  return (adopt, config) => {
    const db = new DatabaseSync(path);
    try {
      db.prepare('UPDATE col SET dconf=?').run(JSON.stringify({ 2: config }));
    } finally {
      db.close();
    }
    importAnkiSource(repo, dir, adopt);
  };
}

for (const fixture of [bundle, profile]) {
  test('Anki ' + fixture.name + ' preserves missing parameters and existing schedules on opt-in', () => {
    const dir = mkdtempSync(join(tmpdir(), 'anki-parameters-'));
    const repo = new Repository(join(dir, 'library'));
    try {
      const run = fixture(repo, dir);
      assert.throws(() => run(true, { ...preset, fsrsParams6: [1, 2] }), /FSRS/);
      assert.equal(repo.query("SELECT count(*) n FROM review_decks WHERE title='Chemistry'").get().n, 0);
      run(false, preset);
      const cards = () => repo.query('SELECT * FROM review_cards').all();
      const before = cards();
      assert.equal(before.length, 1);
      const id = before[0].review_deck_id;
      const read = () => repo.query('SELECT * FROM deck_settings WHERE folder_id=?').get(id);
      assert.equal(read(), undefined);
      const local = { desiredRetention: 0.91, maximumInterval: 1111, fsrsVersion: 'FSRS-7' };
      repo
        .query('INSERT INTO deck_settings(folder_id,overrides,updated_at) VALUES(?,?,1)')
        .run(id, JSON.stringify(local));
      const original = read();
      run(false, preset);
      run(true, undefined);
      assert.deepEqual(read(), original);
      run(true, preset);
      assert.deepEqual(JSON.parse(read().overrides), { ...local, desiredRetention: 0.86, learningSteps: ['2m', '8m'] });
      assert.deepEqual(cards(), before);
    } finally {
      repo.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
