const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const {
  Repository,
  exportLibraryPackage,
  exportSelectedCardsToDirectory,
  extractLibraryPackage,
  importLibraryAsNew,
  mergeLibraryIntoRepository,
  removeExportedNodes,
  resolveLibraryPaths,
} = require('../dist/storage-test.cjs');

test('资料库导出为 .kn、导入为独立新库、以及直接合并到当前库（含重名顺延）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'kn-lib-transfer-'));
  const srcDir = join(root, 'src-lib');
  const pkgFile = join(root, 'english.kn');
  const dataDir = join(root, 'app-data');
  const stateDir = join(root, 'app-state');
  const targetDir = join(root, 'target-lib');

  let srcRepo;
  let newRepo;
  let targetRepo;
  try {
    // 1. 构造源资料库：文件夹 + 普通卡 + 检测卡 + 标签
    srcRepo = new Repository(srcDir);
    const f1 = srcRepo.create({ kind: 'folder', parentId: null, title: '词汇' }).node;
    const c1 = srcRepo.create({
      kind: 'topic',
      parentId: f1.id,
      title: '重名卡',
      content: '源库里的重名卡正文',
    }).node;
    const c2 = srcRepo.create({
      kind: 'cloze',
      parentId: f1.id,
      title: '动词变形',
      content: 'go -> went',
      answer: 'gone',
    }).node;
    srcRepo.query('INSERT INTO node_tags(node_id, tag) VALUES(?,?)').run(c1.id, '英语');
    srcRepo.query('INSERT INTO node_tags(node_id, tag) VALUES(?,?)').run(c1.id, '核心');
    srcRepo.close();
    srcRepo = null;

    // 2. 导出为单文件 .kn
    const exported = await exportLibraryPackage(srcDir, '英语库', pkgFile);
    assert.equal(exported, pkgFile);
    assert.ok(existsSync(pkgFile));

    // 3. 导入为独立新库（含二次导入重名顺延）
    const imp1 = await importLibraryAsNew(stateDir, dataDir, pkgFile);
    assert.equal(imp1.created.name, '英语库');
    const newLibDir = resolveLibraryPaths(dataDir, imp1.created).libraryDir;
    newRepo = new Repository(newLibDir);
    const importedTitles = newRepo
      .query("SELECT title FROM nodes WHERE deleted_at IS NULL AND kind<>'folder' ORDER BY title")
      .all()
      .map(r => r.title);
    assert.deepEqual(importedTitles, ['动词变形', '重名卡']);
    newRepo.close();
    newRepo = null;

    const imp2 = await importLibraryAsNew(stateDir, dataDir, pkgFile);
    assert.notEqual(imp1.created.sharedId, imp2.created.sharedId);
    assert.equal(imp2.created.name, '英语库(2)');
    const imp3 = await importLibraryAsNew(stateDir, dataDir, pkgFile, '英语库(2)');
    assert.equal(imp3.created.name, '英语库(3)');
    assert.equal(new Set([imp1, imp2, imp3].map(result => result.created.sharedId)).size, 3);
    await assert.rejects(importLibraryAsNew(stateDir, dataDir, pkgFile, ''), /1 至 64/);

    // 4. 直接导入合并到已有目标库（目标库已有同名卡片「重名卡」）
    targetRepo = new Repository(targetDir);
    const existingFolder = targetRepo.create({ kind: 'folder', parentId: null, title: '已有目录' }).node;
    targetRepo.create({
      kind: 'topic',
      parentId: existingFolder.id,
      title: '重名卡',
      content: '目标库原有的重名卡',
    });

    const ext1 = await extractLibraryPackage(pkgFile);
    try {
      const report1 = mergeLibraryIntoRepository(targetRepo, ext1.libraryDir, ext1.libraryName);
      assert.equal(report1.folderTitle, '(英语库)');
      assert.equal(report1.cards, 2);
      assert.equal(report1.folders, 1);
    } finally {
      await ext1.cleanup();
    }

    // 再次合并同一个库：承载文件夹顺延为 (英语库)(2)，同名卡片保留原标题和独立身份
    const ext2 = await extractLibraryPackage(pkgFile);
    try {
      const report2 = mergeLibraryIntoRepository(targetRepo, ext2.libraryDir, ext2.libraryName);
      assert.equal(report2.folderTitle, '(英语库)(2)');
      assert.equal(report2.cards, 2);
    } finally {
      await ext2.cleanup();
    }

    const cards = targetRepo
      .query("SELECT id,title,content FROM nodes WHERE deleted_at IS NULL AND kind<>'folder' ORDER BY title")
      .all();
    assert.deepEqual(cards.map(row => row.title), ['动词变形', '动词变形', '重名卡', '重名卡', '重名卡']);
    assert.equal(new Set(cards.map(row => row.id)).size, 5);
    const copies = cards.filter(row => row.content === '源库里的重名卡正文');
    assert.equal(copies.length, 2);
    assert.equal(cards.filter(row => row.content === '目标库原有的重名卡').length, 1);
    for (const copy of copies) {
      const tags = targetRepo.query('SELECT tag FROM node_tags WHERE node_id=? ORDER BY tag').all(copy.id);
      assert.deepEqual(tags.map(row => row.tag), ['核心', '英语']);
    }
  } finally {
    try {
      srcRepo?.close();
    } catch {}
    try {
      newRepo?.close();
    } catch {}
    try {
      targetRepo?.close();
    } catch {}
    rmSync(root, { recursive: true, force: true });
  }
});

test('选中卡片复制导出与剪切导出（完整保留标签、关系、附件、复习排程与复习日志）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'kn-cards-export-'));
  const srcDir = join(root, 'src-lib');
  const stageKeepDir = join(root, 'stage-keep');
  const stageMoveDir = join(root, 'stage-move');
  const pkgKeepFile = join(root, 'selected-keep.kn');
  const targetDir = join(root, 'target-lib');

  let srcRepo;
  let targetRepo;
  try {
    srcRepo = new Repository(srcDir);
    const folder = srcRepo.create({ kind: 'folder', parentId: null, title: '物理' }).node;

    // 写入两个物理附件：一个属于要导出的卡，一个属于留在原库的卡
    const imgBytesA = Buffer.from('fake-png-bytes-card-a');
    const hashA = createHash('sha256').update(imgBytesA).digest('hex');
    const relA = `${hashA.slice(0, 2)}/${hashA}.png`;
    mkdirSync(join(srcDir, 'assets', hashA.slice(0, 2)), { recursive: true });
    writeFileSync(join(srcDir, 'assets', relA), imgBytesA);
    srcRepo
      .query('INSERT INTO assets(id, filename, mime, size, relative_path) VALUES(?,?,?,?,?)')
      .run(hashA, 'diagram.png', 'image/png', imgBytesA.length, relA);

    const imgBytesB = Buffer.from('fake-png-bytes-card-b');
    const hashB = createHash('sha256').update(imgBytesB).digest('hex');
    const relB = `${hashB.slice(0, 2)}/${hashB}.png`;
    mkdirSync(join(srcDir, 'assets', hashB.slice(0, 2)), { recursive: true });
    writeFileSync(join(srcDir, 'assets', relB), imgBytesB);
    srcRepo
      .query('INSERT INTO assets(id, filename, mime, size, relative_path) VALUES(?,?,?,?,?)')
      .run(hashB, 'stay.png', 'image/png', imgBytesB.length, relB);

    const c1 = srcRepo.create({
      kind: 'topic',
      parentId: folder.id,
      title: '牛顿第一定律',
      content: `惯性定律 ![[asset:${hashA}]]`,
    }).node;
    const c2 = srcRepo.create({
      kind: 'cloze',
      parentId: folder.id,
      title: '牛顿第二定律',
      content: 'F = {{c1::ma}}',
      answer: 'F = ma',
    }).node;
    const cStay = srcRepo.create({
      kind: 'topic',
      parentId: folder.id,
      title: '留在原库的卡片',
      content: `保留不动 ![[asset:${hashB}]]`,
    }).node;

    srcRepo.query('INSERT OR IGNORE INTO node_assets(node_id, asset_id) VALUES(?,?)').run(c1.id, hashA);
    srcRepo.query('INSERT OR IGNORE INTO node_assets(node_id, asset_id) VALUES(?,?)').run(cStay.id, hashB);
    srcRepo.query('INSERT INTO node_tags(node_id, tag) VALUES(?,?)').run(c1.id, '力学');
    const [relAId, relBId] = [c1.id, c2.id].sort();
    const origRole = relAId === c1.id ? 'child' : 'parent';
    srcRepo
      .query('INSERT INTO card_relations(parent_id, child_id, kind, source_id, anchor, related_role) VALUES(?,?,?,?,?,?)')
      .run(relAId, relBId, 'related', null, null, origRole);
    srcRepo
      .query(
        `INSERT OR REPLACE INTO review_cards(
           node_id, algorithm, algorithm_version, state, due_at, enabled, revision, updated_at, stage,
           buried_until, learning_step, day_learning, review_deck_id, reps, lapses, scheduled_days,
           folder_id, node_alive_cloze, eligible
         ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        c2.id,
        'fsrs',
        'ts-fsrs/6.0.0:FSRS-6',
        JSON.stringify({ stability: 12.5, difficulty: 4.2, reps: 5, lapses: 1, scheduledDays: 12 }),
        1800000000000,
        1,
        3,
        1799000000000,
        2,
        0,
        0,
        0,
        'deck:default',
        5,
        1,
        12,
        folder.id,
        1,
        1,
      );
    srcRepo
      .query(
        `INSERT OR REPLACE INTO reading_state(
           node_id, due_at, interval_ms, reps, enabled, revision, reading_position, postponed_at,
           buried_until, folder_id, eligible
         ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(c1.id, 1800000000000, 172800000, 3, 1, 2, 0.75, 0, 0, folder.id, 1);
    srcRepo
      .query(
        `INSERT INTO hist.review_log(
           event_id, node_id, reviewed_at, rating, algorithm_version, before_state, after_state, details,
           undone_at, before_stage, last_interval, duration_ms
         ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        'ev-1',
        c2.id,
        1799000000000,
        3,
        'ts-fsrs/6.0.0:FSRS-6',
        '{}',
        '{"stability":12.5}',
        JSON.stringify({ durationMs: 3200 }),
        null,
        1,
        5,
        3200,
      );

    // 1. 复制导出（选 c1、c2，导出为 .kn）：源库不受影响，包内完整包含全部数据
    const keepStage = exportSelectedCardsToDirectory(srcRepo, [c1.id, c2.id], stageKeepDir);
    assert.equal(keepStage.cards, 2);
    assert.equal(keepStage.assets, 1);
    assert.equal(keepStage.reviews, 1);
    await exportLibraryPackage(stageKeepDir, '物理库', pkgKeepFile);
    assert.ok(existsSync(pkgKeepFile));

    // 源库仍有全部 3 张卡片与 2 个物理附件
    const srcCountAfterKeep = srcRepo
      .query("SELECT count(*) AS n FROM nodes WHERE deleted_at IS NULL AND kind<>'folder'")
      .get().n;
    assert.equal(srcCountAfterKeep, 3);
    assert.ok(existsSync(join(srcDir, 'assets', relA)));

    // 2. 剪切导出（直接合并到目标库，再从源库移除 c1、c2）
    const moveStage = exportSelectedCardsToDirectory(srcRepo, [c1.id, c2.id], stageMoveDir);
    targetRepo = new Repository(targetDir);
    const merged = mergeLibraryIntoRepository(targetRepo, stageMoveDir, '物理库');
    assert.equal(merged.folderTitle, '(物理库)');
    assert.equal(merged.cards, 2);
    assert.equal(merged.assets, 1);
    assert.equal(merged.reviews, 1);

    const removed = removeExportedNodes(srcRepo, moveStage.exportedCardIds, moveStage.removableFolderIds);
    assert.equal(removed.removed, 2);

    // 验证源库仅剩 cStay，且 c1 独占的物理附件已清理、cStay 的物理附件完好
    const remainingTitles = srcRepo
      .query("SELECT title FROM nodes WHERE deleted_at IS NULL AND kind<>'folder'")
      .all()
      .map(r => r.title);
    assert.deepEqual(remainingTitles, ['留在原库的卡片']);
    assert.equal(existsSync(join(srcDir, 'assets', relA)), false);
    assert.equal(existsSync(join(srcDir, 'assets', relB)), true);

    // 验证目标库完整保留了所有数据（正文/附件对象、标签、关系、物理附件、FSRS 状态、阅读进度、复习日志）
    const targetC1 = targetRepo.query("SELECT id, content, content_objects FROM nodes WHERE title='牛顿第一定律'").get();
    const targetC2 = targetRepo.query("SELECT id FROM nodes WHERE title='牛顿第二定律'").get();
    assert.ok(targetC1 && targetC2);
    assert.ok(
      String(targetC1.content || '').includes(hashA) || String(targetC1.content_objects || '').includes(hashA),
    );
    assert.deepEqual(readFileSync(join(targetDir, 'assets', relA)), imgBytesA);

    const targetTags = targetRepo
      .query('SELECT tag FROM node_tags WHERE node_id=?')
      .all(targetC1.id)
      .map(r => r.tag);
    assert.deepEqual(targetTags, ['力学']);

    const [tRelA, tRelB] = [targetC1.id, targetC2.id].sort();
    const expectedRole = tRelA === targetC1.id ? 'child' : 'parent';
    const targetRel = targetRepo
      .query('SELECT kind, related_role FROM card_relations WHERE parent_id=? AND child_id=?')
      .get(tRelA, tRelB);
    assert.deepEqual({ ...targetRel }, { kind: 'related', related_role: expectedRole });

    const targetReview = targetRepo.query('SELECT reps, lapses, scheduled_days, state FROM review_cards WHERE node_id=?').get(targetC2.id);
    assert.equal(targetReview.reps, 5);
    assert.equal(targetReview.lapses, 1);
    assert.equal(targetReview.scheduled_days, 12);
    assert.equal(JSON.parse(targetReview.state).stability, 12.5);

    const targetReading = targetRepo.query('SELECT reps, reading_position FROM reading_state WHERE node_id=?').get(targetC1.id);
    assert.equal(targetReading.reps, 3);
    assert.equal(targetReading.reading_position, 0.75);

    const targetLogs = targetRepo.query('SELECT rating, duration_ms FROM hist.review_log WHERE node_id=?').all(targetC2.id);
    assert.equal(targetLogs.length, 1);
    assert.equal(targetLogs[0].rating, 3);
    assert.equal(targetLogs[0].duration_ms, 3200);
  } finally {
    try {
      srcRepo?.close();
    } catch {}
    try {
      targetRepo?.close();
    } catch {}
    rmSync(root, { recursive: true, force: true });
  }
});
