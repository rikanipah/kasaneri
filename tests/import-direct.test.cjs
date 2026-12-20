const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { deflateRawSync } = require('node:zlib');
const { Repository, importAnkiSource, importMarkdownToSystem } = require('../dist/storage-test.cjs');

/** 最小 ZIP 写入器（用于构造真实 .apkg 测试包）。 */
function makeZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const comp = deflateRawSync(raw);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(8, 8); // DEFLATE
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lh, nameBuf, comp);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);
    centralParts.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + comp.length;
  }
  const cd = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cd, eocd]);
}

function createSyntheticAnkiDb(filePath) {
  const db = new DatabaseSync(filePath);
  try {
    db.exec(`
      CREATE TABLE col (id INTEGER PRIMARY KEY, crt INTEGER, mod INTEGER, scm INTEGER, ver INTEGER, dty INTEGER, usn INTEGER, ls INTEGER, conf TEXT, models TEXT, decks TEXT, dconf TEXT, tags TEXT);
      CREATE TABLE notes (id INTEGER PRIMARY KEY, guid TEXT, mid INTEGER, mod INTEGER, usn INTEGER, tags TEXT, flds TEXT, sfld TEXT, csum INTEGER, flags INTEGER, data TEXT);
      CREATE TABLE cards (id INTEGER PRIMARY KEY, nid INTEGER, did INTEGER, ord INTEGER, mod INTEGER, usn INTEGER, type INTEGER, queue INTEGER, due INTEGER, ivl INTEGER, factor INTEGER, reps INTEGER, lapses INTEGER, left INTEGER, odue INTEGER, odid INTEGER, flags INTEGER, data TEXT);
      CREATE TABLE revlog (id INTEGER PRIMARY KEY, cid INTEGER, usn INTEGER, ease INTEGER, ivl INTEGER, lastIvl INTEGER, factor INTEGER, time INTEGER, type INTEGER);
    `);
    const models = {
      '101': {
        id: 101, name: 'Basic', type: 0,
        flds: [{ name: 'Front' }, { name: 'Back' }],
        tmpls: [{ qfmt: '{{Front}}', afmt: '{{FrontSide}}<hr id=answer>{{Back}}' }],
      },
      '102': {
        id: 102, name: 'Cloze', type: 1,
        flds: [{ name: 'Text' }, { name: 'Extra' }],
        tmpls: [{ qfmt: '{{cloze:Text}}', afmt: '{{cloze:Text}}<br>{{Extra}}' }],
      },
    };
    const decks = {
      '1': { id: 1, name: 'Default', conf: 1 },
      '201': { id: 201, name: '物理', conf: 1 },
      '202': { id: 202, name: '物理::热力学', conf: 1 },
    };
    const dconf = {
      '1': { id: 1, desiredRetention: 0.9, new: { delays: [1, 10] }, lapse: { delays: [10], leechFails: 8, leechAction: 0 }, rev: { maxIvl: 36500 } },
    };
    const crt = Math.floor((Date.now() - 10 * 86400000) / 1000);
    db.prepare("INSERT INTO col VALUES(1,?,0,0,11,0,0,0,'{}',?,?,?,'{}')")
      .run(crt, JSON.stringify(models), JSON.stringify(decks), JSON.stringify(dconf));
    db.prepare("INSERT INTO notes VALUES(1001,'g1',101,1700000000,0,' chem thermo ',?,'What',0,0,'')")
      .run('What is \\(H\\)? <img src="fig.png">\x1f<b>Enthalpy</b>');
    db.prepare("INSERT INTO notes VALUES(1002,'g2',102,1700000000,0,' defaulttag ',?,'Enthalpy',0,0,'')")
      .run('{{c1::Enthalpy::state}} is H\x1fExtra note');
    db.prepare('INSERT INTO cards VALUES(2001,1001,202,0,1700000000,0,2,2,12,15,2500,3,0,0,0,0,0,?)')
      .run(JSON.stringify({ s: 14.5, d: 5.2, lrt: 1700000000 }));
    db.prepare("INSERT INTO cards VALUES(2002,1002,1,0,1700000000,0,0,0,1,0,0,0,0,0,0,0,0,'{}')").run();
    db.prepare('INSERT INTO revlog VALUES(1700000001000,2001,0,3,15,5,2500,3500,1)').run();
  } finally {
    db.close();
  }
}

test('importAnkiSource imports .apkg directly into Review zone, maps Default deck to 默认牌组, uses Scheme A todo placement, and deduplicates on re-import', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kn-import-apkg-'));
  const repo = new Repository(join(dir, 'library'), join(dir, 'trash'));
  try {
    const ankiDbFile = join(dir, 'collection.anki2');
    createSyntheticAnkiDb(ankiDbFile);
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]);
    const apkgPath = join(dir, 'sample.apkg');
    writeFileSync(apkgPath, makeZip([
      ['collection.anki2', readFileSync(ankiDbFile)],
      ['media', JSON.stringify({ '0': 'fig.png' })],
      ['0', pngBytes],
    ]));

    const first = importAnkiSource(repo, apkgPath);
    assert.equal(first.cards, 2);
    assert.equal(first.skippedCards, 0);
    assert.equal(first.decks, 2); // 物理 + 热力学（Default 直接并入内置默认牌组，不新建）
    assert.equal(first.media, 1);
    assert.equal(first.history, 1);
    assert.deepEqual(first.missingMedia, []);

    // 待办区方案 A：不往待办树建 Anki 目录，卡片归入 folder:unfiled 且不开启待办推送
    const todoFolders = repo.folders().map(f => f.id);
    assert.deepEqual(todoFolders, ['folder:unfiled']);

    // 复习区：没有叫 Default 的重复牌组；卡片 2002 在 review-deck:default，卡片 2001 在 物理 -> 热力学
    const reviewDecks = repo.zones.listContainers('review');
    assert.equal(reviewDecks.some(d => d.title === 'Default'), false);
    const physics = reviewDecks.find(d => d.title === '物理');
    const thermo = reviewDecks.find(d => d.title === '热力学');
    assert.ok(physics && thermo && thermo.parentId === physics.id);

    const nodes = repo.query("SELECT id, folder_id, parent_id, kind, content, answer FROM nodes WHERE kind='cloze'").all();
    assert.equal(nodes.length, 2);
    for (const n of nodes) {
      assert.equal(n.folder_id, 'folder:unfiled');
      assert.equal(n.parent_id, 'folder:unfiled');
      const rs = repo.query('SELECT enabled FROM reading_state WHERE node_id=?').get(n.id);
      assert.equal(Number(rs.enabled), 0);
    }
    const basicNode = nodes.find(n => String(n.answer).includes('Enthalpy'));
    assert.ok(String(basicNode.content).includes('$H$'));
    assert.match(String(basicNode.content), /!\[\[asset:[a-f0-9]{64}\]\]/);

    const defaultCardRow = repo.query("SELECT review_deck_id FROM review_cards WHERE node_id<>?").get(basicNode.id);
    assert.equal(defaultCardRow.review_deck_id, 'review-deck:default');

    // 重复导入同一个 .apkg：全部去重跳过
    const second = importAnkiSource(repo, apkgPath);
    assert.equal(second.cards, 0);
    assert.equal(second.skippedCards, 2);
  } finally {
    repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('importAnkiSource imports local Anki profile directory (collection.anki2 + collection.media)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kn-import-ankidir-'));
  const repo = new Repository(join(dir, 'library'), join(dir, 'trash'));
  try {
    const profileDir = join(dir, 'User 1');
    mkdirSync(join(profileDir, 'collection.media'), { recursive: true });
    createSyntheticAnkiDb(join(profileDir, 'collection.anki2'));
    writeFileSync(join(profileDir, 'collection.media', 'fig.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));

    const report = importAnkiSource(repo, profileDir);
    assert.equal(report.cards, 2);
    assert.equal(report.media, 1);
    assert.deepEqual(report.missingMedia, []);
  } finally {
    repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('importMarkdownToSystem imports nested Markdown folders into System zone, rewrites local assets, keeps wikilinks untouched, and deduplicates', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kn-import-md-'));
  const repo = new Repository(join(dir, 'library'), join(dir, 'trash'));
  try {
    const vault = join(dir, '化学知识库');
    mkdirSync(join(vault, '热力学', '相平衡'), { recursive: true });
    mkdirSync(join(vault, '.obsidian'), { recursive: true });
    writeFileSync(join(vault, '.obsidian', 'ignored.md'), '# should be skipped');
    writeFileSync(join(vault, '热力学', 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 8, 7, 6]));
    writeFileSync(join(vault, '总览.md'), '---\ntitle: 化学总览\ntags: [化学, 基础]\n---\n参考 [[相图]]，不建双链。\n');
    writeFileSync(join(vault, '热力学', '相平衡', '三相点.md'), '图示：![[pic.png]] 与 ![相图](../pic.png)\n关联 [[化学总览]]\n');

    const first = importMarkdownToSystem(repo, vault);
    assert.equal(first.folders, 3); // 化学知识库 -> 热力学 -> 相平衡
    assert.equal(first.cards, 2);
    assert.equal(first.skippedCards, 0);
    assert.equal(first.media, 1); // 同一张图片去重登记为 1 个 asset
    assert.deepEqual(first.missingMedia, []);

    // 待办区保持干净（仅默认文件夹，且不开启待办推送）
    assert.deepEqual(repo.folders().map(f => f.id), ['folder:unfiled']);

    // 体系区文件夹层级 1:1 对应
    const sysFolders = repo.zones.listContainers('system');
    const rootF = sysFolders.find(f => f.title === '化学知识库');
    const thermoF = sysFolders.find(f => f.title === '热力学');
    const phaseF = sysFolders.find(f => f.title === '相平衡');
    assert.ok(rootF && thermoF && phaseF);
    assert.equal(thermoF.parentId, rootF.id);
    assert.equal(phaseF.parentId, thermoF.id);

    // 提取卡内容、附件重写、双链保留原样、标签写入、无自动关联边
    const overview = repo.query("SELECT id, content, folder_id FROM nodes WHERE title='化学总览'").get();
    assert.ok(overview);
    assert.equal(overview.folder_id, 'folder:unfiled');
    assert.ok(String(overview.content).includes('[[相图]]'));
    const tags = repo.query('SELECT tag FROM node_tags WHERE node_id=? ORDER BY tag').all(overview.id).map(r => r.tag);
    assert.deepEqual(tags, ['化学', '基础']);
    assert.equal(repo.query('SELECT COUNT(*) AS n FROM card_relations').get().n, 0);

    const triple = repo.query("SELECT id, content FROM nodes WHERE title='三相点'").get();
    const assetMatches = [...String(triple.content).matchAll(/!\[\[asset:([a-f0-9]{64})(?:\|[^\]]*)?\]\]/g)];
    assert.equal(assetMatches.length, 2);
    assert.equal(assetMatches[0][1], assetMatches[1][1]);
    assert.equal(existsSync(join(dir, 'library', 'assets', `${assetMatches[0][1]}.png`)), true);

    // 再次导入 + 新增 1 个文件：旧的跳过，仅导入新文件
    writeFileSync(join(vault, '热力学', '吉布斯自由能.md'), '$G = H - TS$');
    const second = importMarkdownToSystem(repo, vault);
    assert.equal(second.cards, 1);
    assert.equal(second.skippedCards, 2);
    assert.equal(second.folders, 0);
  } finally {
    repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Anki 媒体报告在重新打开资料库后仍与导入结果一致', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kn-import-report-'));
  const library = join(dir, 'library');
  const trash = join(dir, 'trash');
  let repo = new Repository(library, trash);
  try {
    const file = join(dir, 'collection.anki2');
    createSyntheticAnkiDb(file);
    const source = new DatabaseSync(file);
    try {
      source.prepare('UPDATE notes SET flds = flds || ? WHERE id = 1001')
        .run('<img src="fig.png"><img src="absent.png"><img src="absent.png">');
    } finally {
      source.close();
    }
    const pack = join(dir, 'report.apkg');
    writeFileSync(pack, makeZip([
      ['collection.anki2', readFileSync(file)],
      ['media', JSON.stringify({ '0': 'fig.png' })],
      ['0', Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])],
    ]));
    repo.db.exec("CREATE TEMP TRIGGER fail_report BEFORE UPDATE ON anki_sources BEGIN SELECT RAISE(ABORT, 'report fault'); END");
    assert.throws(() => importAnkiSource(repo, pack), /report fault/);
    assert.equal(repo.query('SELECT COUNT(*) AS n FROM anki_sources').get().n, 0);
    assert.equal(repo.query("SELECT COUNT(*) AS n FROM nodes WHERE kind='cloze'").get().n, 0);
    repo.db.exec('DROP TRIGGER fail_report');

    const report = importAnkiSource(repo, pack);
    assert.equal(report.media, 1);
    assert.deepEqual(report.missingMedia, ['absent.png']);
    repo.close();
    repo = new Repository(library, trash);
    const stored = () => JSON.parse(repo.query('SELECT details FROM anki_sources WHERE source_key=?')
      .get(report.sourceKey).details).report;
    assert.deepEqual(stored(), report);
    const repeated = importAnkiSource(repo, pack);
    assert.equal(repeated.cards, 0);
    assert.equal(repeated.skippedCards, 2);
    assert.deepEqual(stored(), repeated);
  } finally {
    repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
