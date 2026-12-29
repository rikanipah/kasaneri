// 统一重名处理回归：导入/恢复/合库入口共用共享 Rust 编号（总则 0.1 第 10 项）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const {
  Repository,
  importAnkiExport,
  importMarkdownToSystem,
  importVault,
  mergeLibraryIntoRepository,
} = require('../dist/storage-test.cjs');

function fixture(t, prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const repos = [];
  // Windows 在 SQLite 句柄释放前不能删除资料库目录。
  t.after(() => {
    for (const repo of repos) repo.close();
    rmSync(root, { recursive: true, force: true });
  });
  function openRepo(name) {
    const repo = new Repository(join(root, name));
    repos.push(repo);
    return repo;
  }
  return { root, openRepo };
}

test('合库：承载目录、内部同名文件夹与牌组按共享规则顺延，身份与层级不变', t => {
  const { openRepo } = fixture(t, 'kn-naming-merge-');
  const source = openRepo('source');
  const target = openRepo('target');

  const parent = source.create({ kind: 'folder', title: '父目录' }).node.id;
  const first = source.create({ kind: 'folder', parentId: parent, title: '同名' }).node.id;
  const second = source.create({ kind: 'folder', parentId: parent, title: '另一名' }).node.id;
  // 模拟旧库中同父级同名文件夹。
  source.query("UPDATE nodes SET title='同名' WHERE id=?").run(second);

  const deckA = source.zones.createContainer('review', '牌组');
  const deckB = source.zones.createContainer('review', '另一牌组');
  source.query("UPDATE review_decks SET title='牌组' WHERE id=?").run(deckB);

  target.create({ kind: 'folder', title: '(样本)' });
  const report = mergeLibraryIntoRepository(target, source.dataDir, '样本');
  assert.equal(report.folderTitle, '(样本)(2)');

  const folderRows = target
    .query(
      `SELECT n.title FROM nodes n JOIN nodes c ON n.parent_id=c.id JOIN nodes p ON c.parent_id=p.id
       WHERE p.id=? AND c.kind='folder' AND c.title='父目录' ORDER BY n.position`,
    )
    .all(report.folderId)
    .map(row => row.title);
  assert.deepEqual(folderRows, ['同名', '同名(2)']);

  const rootDeck = target
    .query("SELECT id FROM review_decks WHERE parent_id IS NULL AND title='(样本)'")
    .get();
  assert.ok(rootDeck);
  const deckRows = target
    .query('SELECT title FROM review_decks WHERE parent_id=? ORDER BY position')
    .all(rootDeck.id)
    .map(row => row.title);
  assert.deepEqual(deckRows, ['牌组', '牌组(2)']);
  assert.notEqual(first, second);
  assert.notEqual(deckA, deckB);
});

test('Markdown 导入：体系区同名文件夹按共享规则顺延，既有目录保持不变', t => {
  const { root, openRepo } = fixture(t, 'kn-naming-md-');
  const repo = openRepo('library');
  const existing = repo.zones.createContainer('system', '化学知识库');
  const vault = join(root, '化学知识库');
  mkdirSync(join(vault, '热力学'), { recursive: true });
  writeFileSync(join(vault, '总览.md'), '正文');
  writeFileSync(join(vault, '热力学', '热.md'), '正文');

  const first = importMarkdownToSystem(repo, vault);
  assert.equal(first.folders, 2);
  const folders = repo.zones.listContainers('system');
  const rootFolder = folders.find(folder => folder.title === '化学知识库(2)');
  assert.ok(rootFolder);
  assert.equal(rootFolder.parentId, null);
  assert.equal(folders.find(folder => folder.id === existing).title, '化学知识库');
  assert.equal(folders.find(folder => folder.title === '热力学').parentId, rootFolder.id);

  const second = importMarkdownToSystem(repo, vault);
  assert.equal(second.folders, 2);
  assert.ok(repo.zones.listContainers('system').some(folder => folder.title === '化学知识库(3)'));
});

test('Anki 导出目录重复导入：待办文件夹与复习牌组同名顺延', t => {
  const { root, openRepo } = fixture(t, 'kn-naming-anki-');
  const repo = openRepo('library');
  const bundle = join(root, 'bundle');
  const media = join(root, 'media');
  mkdirSync(bundle);
  mkdirSync(media);
  writeFileSync(
    join(bundle, 'objects.json'),
    JSON.stringify({
      collectionCreatedAt: 1,
      profile: 'fixture',
      today: 100,
      dayCutoff: 86400,
      decks: [{ id: 100, name: '父牌组', conf: 1 }],
      deckConfigs: [],
      models: [],
    }),
  );
  writeFileSync(join(bundle, 'manifest.json'), JSON.stringify({ cards: 0, reviews: 0, mediaNames: [] }));
  writeFileSync(join(bundle, 'cards.jsonl'), '');
  writeFileSync(join(bundle, 'reviews.jsonl'), '');

  importAnkiExport(repo, bundle, media, false, false);
  importAnkiExport(repo, bundle, media, false, false);
  const folderTitles = repo
    .query("SELECT title FROM nodes WHERE kind='folder' AND parent_id IS NULL ORDER BY title")
    .all()
    .map(row => row.title);
  assert.deepEqual(folderTitles, ['父牌组', '父牌组(2)']);
  const deckTitles = repo
    .query("SELECT title FROM review_decks WHERE parent_id IS NULL AND id<>'review-deck:default' ORDER BY title")
    .all()
    .map(row => row.title);
  assert.deepEqual(deckTitles, ['父牌组', '父牌组(2)']);
});

test('旧库导入：重复文件夹名按共享规则顺延且保留原目录身份', t => {
  const { root, openRepo } = fixture(t, 'kn-naming-vault-');
  const repo = openRepo('library');
  const vault = join(root, 'vault');
  mkdirSync(join(vault, '.obsidian', 'plugins', 'leafloop-tree'), { recursive: true });
  writeFileSync(
    join(vault, '.obsidian', 'plugins', 'leafloop-tree', 'data.json'),
    JSON.stringify({
      folders: [
        { id: 'f1', title: '资料' },
        { id: 'f2', title: '资料' },
      ],
      nodes: [],
    }),
  );
  const result = importVault(repo, vault);
  assert.equal(result.count, 2);
  const rows = repo
    .query("SELECT id,title FROM nodes WHERE kind='folder' AND id LIKE 'folder:f%' ORDER BY position")
    .all()
    .map(row => ({ id: row.id, title: row.title }));
  assert.deepEqual(rows, [
    { id: 'folder:f1', title: '资料' },
    { id: 'folder:f2', title: '资料(2)' },
  ]);
});

function ankiPackage(root, deckName) {
  const { DatabaseSync } = require('node:sqlite');
  const { deflateRawSync } = require('node:zlib');
  const dbFile = join(root, 'collection.anki2');
  const db = new DatabaseSync(dbFile);
  try {
    db.exec(`
      CREATE TABLE col (id INTEGER PRIMARY KEY, crt INTEGER, mod INTEGER, scm INTEGER, ver INTEGER, dty INTEGER, usn INTEGER, ls INTEGER, conf TEXT, models TEXT, decks TEXT, dconf TEXT, tags TEXT);
      CREATE TABLE notes (id INTEGER PRIMARY KEY, guid TEXT, mid INTEGER, mod INTEGER, usn INTEGER, tags TEXT, flds TEXT, sfld TEXT, csum INTEGER, flags INTEGER, data TEXT);
      CREATE TABLE cards (id INTEGER PRIMARY KEY, nid INTEGER, did INTEGER, ord INTEGER, mod INTEGER, usn INTEGER, type INTEGER, queue INTEGER, due INTEGER, ivl INTEGER, factor INTEGER, reps INTEGER, lapses INTEGER, left INTEGER, odue INTEGER, odid INTEGER, flags INTEGER, data TEXT);
      CREATE TABLE revlog (id INTEGER PRIMARY KEY, cid INTEGER, usn INTEGER, ease INTEGER, ivl INTEGER, lastIvl INTEGER, factor INTEGER, time INTEGER, type INTEGER);
    `);
    db.prepare("INSERT INTO col VALUES(1,?,0,0,11,0,0,0,'{}','{}',?,'{}','{}')").run(
      Math.floor((Date.now() - 86400000) / 1000),
      JSON.stringify({ 1: { id: 1, name: 'Default', conf: 1 }, 201: { id: 201, name: deckName, conf: 1 } }),
    );
  } finally {
    db.close();
  }
  const raw = require('node:fs').readFileSync(dbFile);
  const name = Buffer.from('collection.anki2', 'utf8');
  const comp = deflateRawSync(raw);
  const lh = Buffer.alloc(30);
  lh.writeUInt32LE(0x04034b50, 0);
  lh.writeUInt16LE(20, 4);
  lh.writeUInt16LE(8, 8);
  lh.writeUInt32LE(comp.length, 18);
  lh.writeUInt32LE(raw.length, 22);
  lh.writeUInt16LE(name.length, 26);
  const ch = Buffer.alloc(46);
  ch.writeUInt32LE(0x02014b50, 0);
  ch.writeUInt16LE(20, 4);
  ch.writeUInt16LE(20, 6);
  ch.writeUInt16LE(8, 10);
  ch.writeUInt32LE(comp.length, 20);
  ch.writeUInt32LE(raw.length, 24);
  ch.writeUInt16LE(name.length, 28);
  const cd = Buffer.concat([ch, name]);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(lh.length + name.length + comp.length, 16);
  const path = join(root, 'deck.apkg');
  writeFileSync(path, Buffer.concat([lh, name, comp, cd, eocd]));
  return path;
}

test('Anki 压缩包重复导入：复习牌组同名按共享规则顺延', t => {
  const { root, openRepo } = fixture(t, 'kn-naming-apkg-');
  const repo = openRepo('library');
  const { importAnkiSource } = require('../dist/storage-test.cjs');
  const path = ankiPackage(root, '物理');
  repo.zones.createContainer('review', '物理');
  const first = importAnkiSource(repo, path);
  const second = importAnkiSource(repo, path);
  assert.equal(first.decks, 1);
  assert.equal(second.decks, 1);
  const titles = repo
    .query("SELECT title FROM review_decks WHERE parent_id IS NULL AND id<>'review-deck:default' ORDER BY title")
    .all()
    .map(row => row.title);
  assert.deepEqual(titles, ['物理', '物理(2)', '物理(3)']);
});
