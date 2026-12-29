const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { deflateRawSync } = require('node:zlib');
const { createHash } = require('node:crypto');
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

test('importAnkiSource imports .apkg directly into Review zone, maps Default deck to 默认牌组, uses Scheme A todo placement, and creates a new batch on re-import', () => {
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

    const firstSnapshot = nodes.map(n => ({ ...repo.getNode(n.id) }));
    const firstCards = repo.query('SELECT node_id, state, due_at, review_deck_id FROM review_cards ORDER BY node_id').all();
    const firstHistory = repo.query('SELECT event_id, node_id, reviewed_at, rating FROM review_log ORDER BY event_id').all();

    const second = importAnkiSource(repo, apkgPath);
    assert.equal(second.cards, 2);
    assert.equal(second.skippedCards, 0);
    assert.equal(second.decks, 2);
    assert.equal(second.history, 1);
    assert.notEqual(second.sourceKey, first.sourceKey);
    const allNodes = repo.query("SELECT id FROM nodes WHERE kind='cloze' ORDER BY rowid").all();
    assert.equal(allNodes.length, 4);
    assert.deepEqual(allNodes.slice(2).map(n => repo.getNode(n.id).title).sort(), firstSnapshot.map(n => n.title).sort());
    const firstIds = new Set(nodes.map(n => n.id));
    const secondIds = allNodes.map(r => r.id).filter(id => !firstIds.has(id));
    assert.equal(secondIds.length, 2);
    for (const id of secondIds) assert.match(id, /^0000-[0-9a-f]{8}-[0-9a-f]{4}-7/);
    for (const before of firstSnapshot) assert.deepEqual(repo.getNode(before.id), before);
    const cardsAfter = repo.query('SELECT node_id, state, due_at, review_deck_id FROM review_cards ORDER BY node_id').all();
    assert.deepEqual(cardsAfter.filter(r => firstIds.has(r.node_id)), firstCards);
    assert.equal(cardsAfter.length, 4);
    const historyAfter = repo.query('SELECT event_id, node_id, reviewed_at, rating FROM review_log ORDER BY event_id').all();
    assert.deepEqual(historyAfter.filter(r => firstIds.has(r.node_id)), firstHistory);
    assert.equal(historyAfter.length, 2);
    assert.equal(new Set(historyAfter.map(r => r.event_id)).size, 2);
    assert.equal(historyAfter.filter(r => firstIds.has(r.node_id)).length, 1);
    assert.equal(historyAfter.filter(r => !firstIds.has(r.node_id)).length, 1);
    const ankiLogs = repo.query('SELECT source_key, review_id, card_id, node_id FROM anki_review_log').all();
    assert.equal(ankiLogs.length, 2);
    assert.deepEqual(new Set(ankiLogs.map(r => r.source_key)), new Set([first.sourceKey, second.sourceKey]));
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

test('importMarkdownToSystem imports nested Markdown folders into System zone, rewrites local assets, keeps wikilinks untouched, and creates a new batch on re-import', () => {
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
    assert.equal(existsSync(join(dir, 'library', 'assets', assetMatches[0][1].slice(0, 2), assetMatches[0][1], 'pic.png')), true);

    const firstCards = repo.query("SELECT id, title, content, folder_id FROM nodes WHERE kind='material' ORDER BY rowid").all();
    const firstFolders = repo.query('SELECT id, parent_id, title FROM system_folders ORDER BY rowid').all();

    writeFileSync(join(vault, '热力学', '吉布斯自由能.md'), '$G = H - TS$');
    const second = importMarkdownToSystem(repo, vault);
    assert.equal(second.cards, 3);
    assert.equal(second.skippedCards, 0);
    assert.equal(second.folders, 3);
    assert.equal(second.media, 1);
    assert.notEqual(second.sourceKey, first.sourceKey);
    const allCards = repo.query("SELECT id, title, content, folder_id FROM nodes WHERE kind='material' ORDER BY rowid").all();
    assert.equal(allCards.length, 5);
    assert.deepEqual(allCards.filter(r => firstCards.some(f => f.id === r.id)), firstCards);
    const secondCards = allCards.filter(r => !firstCards.some(f => f.id === r.id));
    assert.equal(secondCards.length, 3);
    for (const card of secondCards) assert.match(card.id, /^0000-[0-9a-f]{8}-[0-9a-f]{4}-7/);
    assert.deepEqual(
      secondCards.map(card => card.title).sort(),
      ['三相点', '化学总览', '吉布斯自由能'].sort(),
    );
    for (const card of secondCards) assert.doesNotMatch(card.title, /\(\d+\)$/, '重复导入的卡片标题不追加编号');
    assert.deepEqual(
      repo.query('SELECT id, parent_id, title FROM system_folders ORDER BY rowid').all().filter(r => firstFolders.some(f => f.id === r.id)),
      firstFolders,
    );
    assert.equal(
      repo.query("SELECT COUNT(*) AS n FROM nodes WHERE kind='material' AND content LIKE '%参考 [[相图]]%'").get().n,
      2,
    );
    assert.equal(repo.query("SELECT COUNT(*) AS n FROM system_cards").get().n, 5);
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
    assert.equal(report.cards, 2);
    assert.equal(report.skippedCards, 0);
    assert.equal(report.media, 1);
    assert.deepEqual(report.missingMedia, ['absent.png']);
    assert.equal(repo.query("SELECT COUNT(*) AS n FROM nodes WHERE kind='cloze'").get().n, 2);
    assert.equal(repo.query('SELECT COUNT(*) AS n FROM anki_sources').get().n, 1);
    repo.close();
    repo = new Repository(library, trash);
    const stored = key => JSON.parse(repo.query('SELECT details FROM anki_sources WHERE source_key=?')
      .get(key).details).report;
    assert.deepEqual(stored(report.sourceKey), report);
    const repeated = importAnkiSource(repo, pack);
    assert.equal(repeated.cards, 2);
    assert.equal(repeated.skippedCards, 0);
    assert.equal(repeated.media, 1);
    assert.notEqual(repeated.sourceKey, report.sourceKey);
    assert.deepEqual(stored(repeated.sourceKey), repeated);
    assert.deepEqual(stored(report.sourceKey), report);
    assert.equal(repo.query("SELECT COUNT(*) AS n FROM nodes WHERE kind='cloze'").get().n, 4);
    assert.equal(repo.query('SELECT COUNT(*) AS n FROM anki_sources').get().n, 2);
  } finally {
    repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Anki 图片原名优先，只解码一次；重导补齐缺图且不重复入账', () => {
  const root = mkdtempSync(join(tmpdir(), 'kn-anki-names-'));
  const repo = new Repository(join(root, 'library'));
  try {
    const source = join(root, 'collection.anki2');
    createSyntheticAnkiDb(source);
    const db = new DatabaseSync(source);
    const encoded = encodeURIComponent('共享.png');
    try {
      const images = [encoded, '共享.png', 'a%20b.png', '100%.png', '双%2520层.png'];
      db.prepare('UPDATE notes SET flds=? WHERE id=1001')
        .run('问题 ' + images.map(name => '<img src="' + name + '">').join(' ') + '\x1f答案');
    } finally {
      db.close();
    }
    const file = join(root, 'images.apkg');
    const bytes = n => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);
    function pack(names) {
      writeFileSync(file, makeZip([
        ['collection.anki2', readFileSync(source)],
        ['media', JSON.stringify({ ...names })],
        ...names.map((_, i) => [String(i), bytes(i)]),
      ]));
    }
    const names = ['共享.png', 'a%20b.png', 'a b.png', '100%.png', '双 层.png'];
    pack(names);
    const first = importAnkiSource(repo, file, false);
    assert.deepEqual(first.missingMedia, ['双%2520层.png']);
    assert.equal(first.media, 3);
    pack([...names, '双%20层.png']);
    const next = importAnkiSource(repo, file, false);
    assert.deepEqual([next.cards, next.skippedCards, next.history, next.media], [2, 0, 1, 4]);
    const firstLink = repo.query("SELECT node_id FROM external_links WHERE system=? AND external_id='card:2001'").get(first.sourceKey);
    const nextLink = repo.query("SELECT node_id FROM external_links WHERE system=? AND external_id='card:2001'").get(next.sourceKey);
    assert.notEqual(nextLink.node_id, firstLink.node_id);
    const firstRow = repo.query('SELECT content,content_objects,answer,answer_objects FROM nodes WHERE id=?').get(firstLink.node_id);
    const firstText = require('../dist/storage-test.cjs').projectStoredDocuments(firstRow).content;
    assert.match(firstText, /\[缺失附件：双%2520层\.png\]/);
    const row = repo.query('SELECT content,content_objects,answer,answer_objects FROM nodes WHERE id=?').get(nextLink.node_id);
    const text = require('../dist/storage-test.cjs').projectStoredDocuments(row).content;
    const ids = Array.from(text.matchAll(/!\[\[asset:([^\]]+)\]\]/g), m => m[1]);
    const hash = n => require('node:crypto').createHash('sha256').update(bytes(n)).digest('hex');
    assert.deepEqual(ids, [0, 0, 1, 3, 5].map(hash));
  } finally {
    repo.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Anki 再学习依照来源牌组剩余步数，按日与秒级到期分开处理', () => {
  const root = mkdtempSync(join(tmpdir(), 'kn-anki-steps-'));
  const repo = new Repository(join(root, 'library'));
  try {
    repo.setSetting('studySettings', { dayStartHour: 9 });
    const source = join(root, 'collection.anki2');
    createSyntheticAnkiDb(source);
    const db = new DatabaseSync(source);
    try {
      // 来源比 UTC 快 8 小时，建库时当地为 3 月 7 日凌晨。
      db.prepare('UPDATE col SET crt=?,conf=?,dconf=?').run(
        Date.UTC(2026, 2, 6, 20) / 1000,
        JSON.stringify({ creationOffset: -480 }),
        JSON.stringify({ 1: { id: 1, new: { delays: [1, 10] }, lapse: { delays: [2, 8, 1440] } } }),
      );
      db.exec('UPDATE cards SET type=3,queue=3,due=3,left=1001 WHERE id=2001');
      db.exec('UPDATE cards SET type=1,queue=1,due=1790000000,left=1001 WHERE id=2002');
    } finally {
      db.close();
    }
    importAnkiSource(repo, root, false);
    const rows = repo.query('SELECT stage,learning_step,day_learning,due_at,state FROM review_cards ORDER BY stage').all();
    assert.deepEqual(rows.map(r => [r.stage, r.learning_step, JSON.parse(r.state).learningStep, r.day_learning, r.due_at]), [
      [1, 1, 1, 0, 1790000000000],
      [3, 2, 2, 1, Date.UTC(2026, 2, 10, 9)],
    ]);
  } finally {
    repo.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('08-02 大包流式导入保持牌组/历史顺序与末次复习一致，写卡失败仅回收本次新增附件并可重试', () => {
  const { createHash } = require('node:crypto');
  const root = mkdtempSync(join(tmpdir(), 'kn-anki-0802-'));
  const repo = new Repository(join(root, 'library'), join(root, 'trash'));
  try {
    // 1) 预置已有附件 pre.png，构造含 pre.png + new.png 的 .apkg；写第 2 张卡失败时仅回收 new.png，保留 pre.png，解除后重试成功
    const preBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 11, 22, 33, 44]);
    const newBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 55, 66, 77, 88]);
    const preHash = createHash('sha256').update(preBytes).digest('hex');
    const newHash = createHash('sha256').update(newBytes).digest('hex');
    const preRel = `${preHash.slice(0, 2)}/${preHash}/pre.png`;
    const newHashDir = join(repo.dataDir, 'assets', newHash.slice(0, 2), newHash);
    const preDisk = join(repo.dataDir, 'assets', ...preRel.split('/'));
    mkdirSync(join(repo.dataDir, 'assets', preHash.slice(0, 2), preHash), { recursive: true });
    writeFileSync(preDisk, preBytes);
    repo.registerAsset({ id: preHash, filename: 'pre.png', mime: 'image/png', size: preBytes.length, relativePath: preRel });

    const failSrc = join(root, 'fail.anki2');
    createSyntheticAnkiDb(failSrc);
    const fdb = new DatabaseSync(failSrc);
    try {
      fdb.prepare('UPDATE notes SET flds=? WHERE id=1001').run('问题1 <img src="pre.png"> <img src="new.png">\x1f答案1');
    } finally {
      fdb.close();
    }
    const failPkg = join(root, 'fail.apkg');
    writeFileSync(
      failPkg,
      makeZip([
        ['collection.anki2', readFileSync(failSrc)],
        ['media', JSON.stringify({ '0': 'pre.png', '1': 'new.png' })],
        ['0', preBytes],
        ['1', newBytes],
      ]),
    );
    repo.db.exec(
      "CREATE TEMP TRIGGER fail_second_link BEFORE INSERT ON external_links WHEN NEW.external_id='card:2002' BEGIN SELECT RAISE(ABORT,'anki-write-fault'); END",
    );
    assert.throws(() => importAnkiSource(repo, failPkg, false), /anki-write-fault/);
    assert.equal(existsSync(newHashDir), false, '失败回滚必须删除本次新复制的未登记附件及其空目录');
    assert.ok(!repo.getAsset(newHash), '回滚后不得残留新附件登记');
    assert.equal(existsSync(preDisk), true, '已有附件文件必须保留');
    assert.ok(repo.getAsset(preHash), '已有附件登记必须保留');
    repo.db.exec('DROP TRIGGER temp.fail_second_link');

    const retried = importAnkiSource(repo, failPkg, false);
    assert.equal(retried.cards, 2);
    assert.equal(retried.media, 2);
    const storedNew = repo.getAsset(newHash);
    assert.ok(storedNew, '重试后新附件必须登记');
    const newDisk = join(repo.dataDir, 'assets', ...storedNew.relativePath.split('/'));
    assert.equal(existsSync(newDisk), true);
    assert.deepEqual(readFileSync(newDisk), newBytes);
    assert.deepEqual(readFileSync(preDisk), preBytes);

    // 2) 流式大包（300 卡、6000 条有序 revlog）：核对牌组、卡数、历史顺序与 lastReviewAt 一致性
    const bigSrc = join(root, 'big.anki2');
    createSyntheticAnkiDb(bigSrc);
    const bdb = new DatabaseSync(bigSrc);
    try {
      bdb.exec('DELETE FROM notes; DELETE FROM cards; DELETE FROM revlog;');
      const insNote = bdb.prepare('INSERT INTO notes(id,guid,mid,mod,usn,tags,flds,sfld,csum,flags,data) VALUES(?,?,?,?,?,?,?,?,?,?,?)');
      const insCard = bdb.prepare('INSERT INTO cards(id,nid,did,ord,mod,usn,type,queue,due,ivl,factor,reps,lapses,left,odue,odid,flags,data) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
      const insRev = bdb.prepare('INSERT INTO revlog(id,cid,usn,ease,ivl,lastIvl,factor,time,type) VALUES(?,?,?,?,?,?,?,?,?)');
      const baseAt = 1710000000000;
      bdb.exec('BEGIN');
      for (let i = 1; i <= 300; i++) {
        const nid = 5000 + i;
        const cid = 9000 + i;
        insNote.run(nid, 'g' + i, 1, 1710000000, -1, ' big ', `题 ${i}\x1f答 ${i}`, `题 ${i}`, i, 0, '');
        insCard.run(cid, nid, 100, 0, 1710000000, -1, 2, 2, 20, 10, 2500, 20, 0, 0, 0, 0, 0, '{}');
        for (let r = 0; r < 20; r++) {
          insRev.run(baseAt + i * 100000 + r * 1000, cid, -1, (r % 4) + 1, r + 1, r, 2500, 1200, 1);
        }
      }
      bdb.exec('COMMIT');
    } finally {
      bdb.close();
    }
    const bigPkg = join(root, 'big.apkg');
    writeFileSync(bigPkg, makeZip([['collection.anki2', readFileSync(bigSrc)], ['media', '{}']]));
    const bigReport = importAnkiSource(repo, bigPkg, false);
    assert.equal(bigReport.cards, 300);
    assert.equal(bigReport.history, 6000);
    const sampleLink = repo.query("SELECT node_id FROM external_links WHERE system=? AND external_id='card:9300'").get(bigReport.sourceKey);
    assert.ok(sampleLink);
    const sampleState = JSON.parse(repo.query('SELECT state FROM review_cards WHERE node_id=?').get(sampleLink.node_id).state);
    assert.equal(Date.parse(sampleState.lastReviewAt), 1710000000000 + 300 * 100000 + 19 * 1000);
    const revTimes = repo.query('SELECT reviewed_at FROM review_log WHERE node_id=? ORDER BY rowid').all(sampleLink.node_id).map(r => r.reviewed_at);
    assert.equal(revTimes.length, 20);
    for (let i = 1; i < revTimes.length; i++) assert.ok(revTimes[i] > revTimes[i - 1], '流式导入须保持 revlog 严格有序');
  } finally {
    repo.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('连续两次导入同一 Anki 包均新建卡片，两批各自保留排程、历史并参与 FSRS-6 训练', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kn-import-apkg-twice-'));
  const repo = new Repository(join(dir, 'library'), join(dir, 'trash'));
  try {
    const ankiDbFile = join(dir, 'collection.anki2');
    createSyntheticAnkiDb(ankiDbFile);
    const apkgPath = join(dir, 'sample.apkg');
    writeFileSync(apkgPath, makeZip([
      ['collection.anki2', readFileSync(ankiDbFile)],
      ['media', JSON.stringify({ '0': 'fig.png' })],
      ['0', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00])],
    ]));
    const { optimizationGlobalSummary } = require('../dist/storage-test.cjs');

    const first = importAnkiSource(repo, apkgPath);
    assert.equal(first.cards, 2);
    assert.equal(first.history, 1);
    const firstNodes = repo.query("SELECT id FROM nodes WHERE kind='cloze' ORDER BY rowid").all().map(r => r.id);
    const firstSnapshot = firstNodes.map(id => ({ ...repo.getNode(id) }));
    const firstCards = repo.query('SELECT node_id, state, due_at, stage, review_deck_id FROM review_cards ORDER BY node_id').all();
    const firstLogs = repo.query('SELECT event_id, node_id, reviewed_at, rating, details FROM review_log ORDER BY event_id').all();
    const firstRaw = repo.query('SELECT source_key, review_id, card_id, node_id FROM anki_review_log ORDER BY review_id').all();

    const second = importAnkiSource(repo, apkgPath);
    assert.equal(second.cards, 2);
    assert.equal(second.skippedCards, 0);
    assert.equal(second.history, 1);
    assert.equal(second.decks, 2);
    assert.notEqual(second.sourceKey, first.sourceKey);

    const allNodes = repo.query("SELECT id FROM nodes WHERE kind='cloze' ORDER BY rowid").all().map(r => r.id);
    assert.equal(allNodes.length, 4);
    const secondNodes = allNodes.filter(id => !firstNodes.includes(id));
    assert.equal(secondNodes.length, 2);
    for (const id of secondNodes) assert.match(id, /^0000-[0-9a-f]{8}-[0-9a-f]{4}-7/);
    assert.equal(new Set(allNodes).size, 4);
    for (const before of firstSnapshot) assert.deepEqual(repo.getNode(before.id), before, '第一批卡片保持不变');

    const cards = repo.query('SELECT node_id, state, due_at, stage, review_deck_id FROM review_cards ORDER BY node_id').all();
    assert.equal(cards.length, 4);
    assert.deepEqual(cards.filter(r => firstNodes.includes(r.node_id)), firstCards, '第一批排程保持不变');
    const secondCards = cards.filter(r => secondNodes.includes(r.node_id));
    assert.equal(secondCards.length, 2);
    for (const row of secondCards) {
      const state = JSON.parse(row.state);
      assert.equal(state.cardId, row.node_id);
      if (Number(row.stage) === 2) assert.ok(state.stability > 0 && state.difficulty > 0);
    }
    const learnedStates = cards
      .filter(r => Number(r.stage) === 2)
      .map(r => JSON.parse(r.state))
      .map(s => [s.stability, s.difficulty, s.reps, s.scheduledDays]);
    assert.equal(learnedStates.length, 2);
    assert.deepEqual(learnedStates[0], learnedStates[1]);
    const allDeckIds = cards.filter(r => r.review_deck_id !== 'review-deck:default').map(r => r.review_deck_id);
    assert.equal(new Set(allDeckIds).size, 2, '两批卡片各自新建目标牌组');

    const logs = repo.query('SELECT event_id, node_id, reviewed_at, rating, details FROM review_log ORDER BY event_id').all();
    assert.equal(logs.length, 2);
    assert.deepEqual(logs.filter(r => firstNodes.includes(r.node_id)), firstLogs, '第一批历史保持不变');
    const secondLogs = logs.filter(r => secondNodes.includes(r.node_id));
    assert.equal(secondLogs.length, 1);
    assert.equal(new Set(logs.map(r => r.event_id)).size, 2, '两批 review_log event_id 不冲突');
    assert.equal(JSON.parse(secondLogs[0].details).sourceKey, second.sourceKey);

    const rawLogs = repo.query('SELECT source_key, review_id, card_id, node_id FROM anki_review_log ORDER BY source_key, review_id').all();
    assert.equal(rawLogs.length, 2);
    assert.deepEqual(rawLogs.filter(r => r.source_key === first.sourceKey), firstRaw);
    assert.equal(rawLogs.filter(r => r.source_key === second.sourceKey).length, 1);
    assert.equal(rawLogs.find(r => r.source_key === first.sourceKey).node_id, firstLogs[0].node_id);
    assert.equal(rawLogs.find(r => r.source_key === second.sourceKey).node_id, secondLogs[0].node_id);

    assert.equal(optimizationGlobalSummary(repo, 0).count, 2, '两批符合条件的记录分别参与 FSRS-6 训练');
  } finally {
    repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Markdown 同批导入中断回滚后重试不产生重复写入', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kn-import-md-rollback-'));
  const repo = new Repository(join(dir, 'library'), join(dir, 'trash'));
  try {
    const vault = join(dir, 'vault');
    mkdirSync(vault);
    writeFileSync(join(vault, 'a.md'), '# A');
    writeFileSync(join(vault, 'b.md'), '# B');
    repo.db.exec(
      "CREATE TEMP TRIGGER fail_md_link BEFORE INSERT ON external_links WHEN NEW.external_id='file:b.md' BEGIN SELECT RAISE(ABORT,'md-write-fault'); END",
    );
    assert.throws(() => importMarkdownToSystem(repo, vault), /md-write-fault/);
    assert.equal(repo.query("SELECT COUNT(*) n FROM nodes WHERE kind='material'").get().n, 0);
    assert.equal(repo.query('SELECT COUNT(*) n FROM system_cards').get().n, 0);
    assert.equal(repo.query("SELECT COUNT(*) n FROM system_folders WHERE id LIKE 'system-folder:md:%'").get().n, 0);
    assert.equal(repo.query('SELECT COUNT(*) n FROM external_links').get().n, 0);
    repo.db.exec('DROP TRIGGER temp.fail_md_link');

    const report = importMarkdownToSystem(repo, vault);
    assert.equal(report.cards, 2);
    assert.equal(report.skippedCards, 0);
    assert.equal(report.folders, 1);
    assert.equal(repo.query("SELECT COUNT(*) n FROM nodes WHERE kind='material'").get().n, 2);
    assert.equal(repo.query('SELECT COUNT(*) n FROM system_cards').get().n, 2);
    assert.equal(repo.query("SELECT COUNT(*) n FROM system_folders WHERE id LIKE 'system-folder:md:%'").get().n, 1);
    assert.equal(repo.query('SELECT COUNT(*) n FROM external_links WHERE system=?').get(report.sourceKey).n, 2);
  } finally {
    repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Markdown 导入同步检查回调在首卡附件后及提交前抛错均整批回滚并可重试', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kn-import-md-check-'));
  const repo = new Repository(join(dir, 'library'), join(dir, 'trash'));
  try {
    const vault = join(dir, 'vault');
    mkdirSync(vault);
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 5, 6, 7, 8]);
    const assetHash = createHash('sha256').update(pngBytes).digest('hex');
    const assetDisk = join(dir, 'library', 'assets', assetHash.slice(0, 2), assetHash, 'pic.png');
    const assetDir = join(dir, 'library', 'assets', assetHash.slice(0, 2), assetHash);
    writeFileSync(join(vault, 'pic.png'), pngBytes);
    writeFileSync(join(vault, 'a.md'), '第一张 ![[pic.png]]\n');
    writeFileSync(join(vault, 'b.md'), '第二张\n');

    const assertRolledBack = () => {
      assert.equal(repo.query("SELECT COUNT(*) n FROM nodes WHERE kind='material'").get().n, 0);
      assert.equal(repo.query('SELECT COUNT(*) n FROM system_cards').get().n, 0);
      assert.equal(repo.query("SELECT COUNT(*) n FROM system_folders WHERE id LIKE 'system-folder:md:%'").get().n, 0);
      assert.equal(repo.query('SELECT COUNT(*) n FROM external_links').get().n, 0);
      assert.equal(repo.query('SELECT COUNT(*) n FROM assets').get().n, 0);
      assert.equal(existsSync(assetDisk), false, '整批回滚须删除本次复制的附件文件');
      assert.equal(existsSync(assetDir), false, '整批回滚须清理本次新建的空附件目录');
    };

    let sawFirstCardAndAsset = false;
    const failAfterFirstCard = committing => {
      if (committing === true) return;
      const cards = repo.query("SELECT COUNT(*) n FROM nodes WHERE kind='material'").get().n;
      const registered = repo.query('SELECT 1 FROM assets WHERE id=?').get(assetHash);
      if (cards > 0 && registered && existsSync(assetDisk)) {
        sawFirstCardAndAsset = true;
        throw new Error('md-check-progress-fault');
      }
    };
    assert.throws(() => importMarkdownToSystem(repo, vault, failAfterFirstCard), /md-check-progress-fault/);
    assert.equal(sawFirstCardAndAsset, true, '回调须在首卡及附件写入后触发进度检查');
    assertRolledBack();

    let sawCommitting = false;
    const failOnCommit = committing => {
      if (committing === true) {
        sawCommitting = true;
        throw new Error('md-check-commit-fault');
      }
    };
    assert.throws(() => importMarkdownToSystem(repo, vault, failOnCommit), /md-check-commit-fault/);
    assert.equal(sawCommitting, true, '提交前须以 committing===true 调用同步回调');
    assertRolledBack();

    let commitChecks = 0;
    const report = importMarkdownToSystem(repo, vault, committing => {
      if (committing === true) commitChecks += 1;
    });
    assert.ok(commitChecks >= 1, '重试成功前须以 committing===true 调用同步回调');
    assert.equal(report.cards, 2);
    assert.equal(report.skippedCards, 0);
    assert.equal(report.folders, 1);
    assert.equal(report.media, 1);
    assert.deepEqual(report.missingMedia, []);
    assert.equal(repo.query("SELECT COUNT(*) n FROM nodes WHERE kind='material'").get().n, 2);
    assert.equal(repo.query('SELECT COUNT(*) n FROM system_cards').get().n, 2);
    assert.equal(repo.query("SELECT COUNT(*) n FROM system_folders WHERE id LIKE 'system-folder:md:%'").get().n, 1);
    assert.equal(repo.query('SELECT COUNT(*) n FROM external_links WHERE system=?').get(report.sourceKey).n, 2);
    assert.ok(repo.getAsset(assetHash), '重试后附件须重新登记');
    assert.equal(existsSync(assetDisk), true);
    assert.deepEqual(readFileSync(assetDisk), pngBytes);
  } finally {
    repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Anki 导入同步检查回调在导入中及提交前抛取消异常均整批回滚并可重试（FSRS-6）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kn-import-anki-check-'));
  const repo = new Repository(join(dir, 'library'), join(dir, 'trash'));
  try {
    const sourceDb = join(dir, 'collection.anki2');
    createSyntheticAnkiDb(sourceDb);
    const seedBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const targetBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 5, 6, 7, 8]);
    const seedHash = createHash('sha256').update(seedBytes).digest('hex');
    const targetHash = createHash('sha256').update(targetBytes).digest('hex');
    const targetAssetDir = join(repo.dataDir, 'assets', targetHash.slice(0, 2), targetHash);
    const seedPkg = join(dir, 'seed.apkg');
    const targetPkg = join(dir, 'target.apkg');
    writeFileSync(seedPkg, makeZip([
      ['collection.anki2', readFileSync(sourceDb)],
      ['media', JSON.stringify({ '0': 'fig.png' })],
      ['0', seedBytes],
    ]));
    writeFileSync(targetPkg, makeZip([
      ['collection.anki2', readFileSync(sourceDb)],
      ['media', JSON.stringify({ '0': 'fig.png' })],
      ['0', targetBytes],
    ]));

    const seedReport = importAnkiSource(repo, seedPkg, false);
    assert.equal(seedReport.cards, 2);
    assert.equal(seedReport.history, 1);
    assert.equal(seedReport.media, 1);
    const seedAsset = repo.getAsset(seedHash);
    assert.ok(seedAsset, '预置附件须已登记');
    const seedAssetDisk = join(repo.dataDir, 'assets', ...seedAsset.relativePath.split('/'));
    assert.deepEqual(readFileSync(seedAssetDisk), seedBytes);

    const tables = [
      'nodes',
      'review_cards',
      'review_log',
      'anki_review_log',
      'anki_sources',
      'assets',
      'external_links',
      'review_decks',
      'node_tags',
      'reading_state',
      'deck_settings',
      'memory_events',
      'sync_op_stream',
    ];
    const snapshot = () =>
      Object.fromEntries(
        tables.map(table => [
          table,
          repo.query(`SELECT * FROM ${table}`).all().map(row => JSON.stringify(row)).sort(),
        ]),
      );
    const baseline = snapshot();
    const seedCards = repo.query("SELECT COUNT(*) n FROM nodes WHERE kind='cloze'").get().n;
    const seedHistory = repo.query('SELECT COUNT(*) n FROM anki_review_log').get().n;

    const assertRestored = () => {
      assert.deepEqual(snapshot(), baseline, '取消后卡片、附件、历史与已有数据须保持原状');
      assert.equal(repo.getAsset(targetHash), undefined, '取消后不得残留本次附件登记');
      assert.equal(existsSync(targetAssetDir), false, '取消后须删除本次复制的附件文件及空目录');
      assert.deepEqual(readFileSync(seedAssetDisk), seedBytes, '已有附件文件须保持不变');
    };

    let sawProgress = false;
    const cancelDuringImport = committing => {
      if (committing === true) return;
      const cards = repo.query("SELECT COUNT(*) n FROM nodes WHERE kind='cloze'").get().n;
      if (cards > seedCards && repo.getAsset(targetHash) && existsSync(targetAssetDir)) {
        sawProgress = true;
        throw new Error('anki-check-progress-cancel');
      }
    };
    assert.throws(
      () => importAnkiSource(repo, targetPkg, false, cancelDuringImport),
      /anki-check-progress-cancel/,
    );
    assert.equal(sawProgress, true, '回调须在导入中写入卡片及附件后触发进度检查');
    assertRestored();

    let sawCommit = false;
    const cancelBeforeCommit = committing => {
      if (committing !== true) return;
      const cards = repo.query("SELECT COUNT(*) n FROM nodes WHERE kind='cloze'").get().n;
      const history = repo.query('SELECT COUNT(*) n FROM anki_review_log').get().n;
      assert.ok(cards > seedCards, '提交前取消回调须能看到本批卡片');
      assert.ok(history > seedHistory, '提交前取消回调须能看到本批历史');
      assert.ok(repo.getAsset(targetHash), '提交前取消回调须能看到本批附件');
      assert.equal(existsSync(targetAssetDir), true);
      sawCommit = true;
      throw new Error('anki-check-commit-cancel');
    };
    assert.throws(
      () => importAnkiSource(repo, targetPkg, false, cancelBeforeCommit),
      /anki-check-commit-cancel/,
    );
    assert.equal(sawCommit, true, '提交前须以 committing===true 调用同步回调');
    assertRestored();

    let commitChecks = 0;
    const report = importAnkiSource(repo, targetPkg, false, committing => {
      if (committing === true) commitChecks += 1;
    });
    assert.ok(commitChecks >= 1, '重试成功前须以 committing===true 调用同步回调');
    assert.equal(report.cards, 2);
    assert.equal(report.skippedCards, 0);
    assert.equal(report.history, 1);
    assert.equal(report.media, 1);
    assert.deepEqual(report.missingMedia, []);
    assert.notEqual(report.sourceKey, seedReport.sourceKey);

    const after = snapshot();
    for (const table of tables) {
      const afterRows = new Set(after[table]);
      for (const row of baseline[table]) assert.ok(afterRows.has(row), `${table} 已有数据须保持不变`);
    }
    assert.equal(repo.query("SELECT COUNT(*) n FROM nodes WHERE kind='cloze'").get().n, 4);
    assert.equal(repo.query('SELECT COUNT(*) n FROM anki_sources').get().n, 2);
    assert.equal(repo.query('SELECT COUNT(*) n FROM anki_review_log').get().n, 2);
    assert.equal(repo.query('SELECT COUNT(*) n FROM review_log').get().n, 2);
    assert.equal(repo.query('SELECT COUNT(*) n FROM assets').get().n, 2);
    assert.equal(repo.query('SELECT COUNT(*) n FROM external_links WHERE system=?').get(report.sourceKey).n, 2);
    const storedAsset = repo.getAsset(targetHash);
    assert.ok(storedAsset, '重试后附件须重新登记');
    const targetAssetDisk = join(repo.dataDir, 'assets', ...storedAsset.relativePath.split('/'));
    assert.deepEqual(readFileSync(targetAssetDisk), targetBytes);

    const importedCards = repo
      .query(
        'SELECT algorithm, algorithm_version FROM review_cards WHERE node_id IN (SELECT node_id FROM external_links WHERE system=?)',
      )
      .all(report.sourceKey);
    assert.equal(importedCards.length, 2);
    for (const row of importedCards) {
      assert.equal(row.algorithm, 'fsrs');
      assert.equal(row.algorithm_version, 'ts-fsrs/6.0.0:FSRS-6');
    }
  } finally {
    repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
