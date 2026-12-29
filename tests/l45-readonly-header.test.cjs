/** L45 资料库存储、非 WAL 错配零字节改写、旧库兼容、FTS 重建与整库灾备隔离验收。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const {
  Repository,
  StudyService,
  CardRelations,
  ContentJournal,
  openLibraryV48,
  inconsistentHistory,
  writeRecoveryReport,
  writeBackupPackage,
  importLibraryAsNew,
  resolveLibraryPaths,
  saveBeforeRestore,
  createArchive,
  archiveRoot,
  versions,
  unpackArchive,
  buildAssetRelativePath,
} = require('../dist/storage-test.cjs');
const { Worker } = require('node:worker_threads');

const sha256 = data => createHash('sha256').update(data).digest('hex');

function snapshotFile(filePath) {
  const bytes = fs.readFileSync(filePath);
  return { bytes, sha256: sha256(bytes), size: bytes.length };
}

function assertByteIdentical(filePath, before, label) {
  const after = fs.readFileSync(filePath);
  const diffs = [];
  const len = Math.max(before.bytes.length, after.length);
  for (let i = 0; i < len && diffs.length < 16; i++) {
    if (before.bytes[i] !== after[i]) diffs.push({ offset: i, before: before.bytes[i], after: after[i] });
  }
  assert.equal(
    sha256(after),
    before.sha256,
    `${label} SHA-256 发生变化 (${diffs.length} 处差异: ${JSON.stringify(diffs)})`,
  );
  assert.deepEqual(after, before.bytes, `${label} 字节内容发生变化`);
}

function convertToNonWal(sqliteFile) {
  const db = new DatabaseSync(sqliteFile);
  try {
    const row = db.prepare('PRAGMA journal_mode=DELETE').get();
    assert.equal(String(row.journal_mode).toLowerCase(), 'delete');
    assert.equal(db.prepare('PRAGMA integrity_check(1)').get().integrity_check, 'ok');
  } finally {
    db.close();
  }
  for (const suffix of ['-wal', '-shm', '-journal']) {
    fs.rmSync(sqliteFile + suffix, { force: true });
  }
  const header = fs.readFileSync(sqliteFile).subarray(0, 100);
  assert.equal(header[18], 1, `${sqliteFile} 应为非 WAL 写入版本 1`);
  assert.equal(header[19], 1, `${sqliteFile} 应为非 WAL 读取版本 1`);
}

function assertValidStandaloneSqlite(sqliteFile) {
  const db = new DatabaseSync(sqliteFile, { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA integrity_check(1)').get().integrity_check, 'ok');
  } finally {
    db.close();
  }
}

test('L45 对照组：评分后正常关库重开可正常读写，且评分历史与排程一致', async t => {
  const root = fs.mkdtempSync(join(tmpdir(), 'kn-l45-ctrl-'));
  const libraryDir = join(root, 'source', 'library');
  const upgradeDir = join(root, 'upgrade');
  let db;
  t.after(() => {
    if (db?.db?.isOpen) db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  ({ repository: db } = await openLibraryV48(libraryDir, upgradeDir));
  const folderId = db.ensureDefaultFolder();
  const card = db.create({
    kind: 'cloze',
    parentId: folderId,
    title: '对照检测卡',
    content: '对照正文 {{c1::记忆}}',
    answer: '记忆答案',
  }).node;
  const study = await StudyService.create(db);
  study.register(card.id);
  study.setEnabled(card.id, true);
  const session = study.start(folderId, 'cards');
  study.grade({
    sessionId: session.sessionId,
    token: session.item.token,
    revision: session.item.revision,
    rating: 3,
  });
  db.close();

  assert.equal(inconsistentHistory(libraryDir), false);
  ({ repository: db } = await openLibraryV48(libraryDir, upgradeDir));
  assert.equal(db.query('SELECT count(*) AS n FROM review_log').get().n, 1);
  assert.equal(db.query('SELECT reps FROM review_cards WHERE node_id=?').get(card.id).reps, 1);
  // 正常读写验证
  db.setSetting('l45ControlWrite', { ok: true });
  assert.deepEqual(db.getSetting('l45ControlWrite'), { ok: true });
  const current = db.getNode(card.id);
  db.save({ id: card.id, revision: current.revision, content: '重开后可编辑正文', answer: '记忆答案' });
  assert.equal(db.getNode(card.id).content, '重开后可编辑正文');
  db.close();
});

test('L45 非 WAL 错配样本：预检与绕过预检直开均拒绝写入且主/历史库零字节改写，只读恢复可导出且不补造历史', async t => {
  const root = fs.mkdtempSync(join(tmpdir(), 'kn-l45-nonwal-'));
  const libraryDir = join(root, 'source', 'library');
  const upgradeDir = join(root, 'upgrade');
  const exportDir = join(root, 'recovery-out');
  fs.mkdirSync(exportDir, { recursive: true });
  let db;
  t.after(() => {
    if (db?.db?.isOpen) db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  // 1. 建库、写入卡片与真实附件
  ({ repository: db } = await openLibraryV48(libraryDir, upgradeDir));
  const folderId = db.ensureDefaultFolder();
  const assetBytes = Buffer.from('L45-intact-asset-payload-二进制载荷');
  const assetId = sha256(assetBytes);
  const assetRel = buildAssetRelativePath(assetId, 'sample.txt');
  const assetFull = join(libraryDir, 'assets', assetRel);
  fs.mkdirSync(dirname(assetFull), { recursive: true });
  fs.writeFileSync(assetFull, assetBytes);
  db.registerAsset({
    id: assetId,
    relativePath: assetRel,
    mime: 'text/plain',
    size: assetBytes.length,
    filename: 'sample.txt',
  });
  const card = db.create({
    kind: 'cloze',
    parentId: folderId,
    title: '非WAL错配卡',
    content: `<script>alert("xss")</script> 正文 ![[asset:${assetId}]]`,
    answer: '错配测试答案',
  }).node;
  const study = await StudyService.create(db);
  study.register(card.id);
  study.setEnabled(card.id, true);
  db.close();

  // 备份评分前的非 WAL history.sqlite
  const preGradeHist = join(root, 'history-before-grade.sqlite');
  fs.copyFileSync(join(libraryDir, 'history.sqlite'), preGradeHist);
  convertToNonWal(preGradeHist);

  // 2. 评分并正常关库
  ({ repository: db } = await openLibraryV48(libraryDir, upgradeDir));
  const activeStudy = await StudyService.create(db);
  const session = activeStudy.start(folderId, 'cards');
  activeStudy.grade({
    sessionId: session.sessionId,
    token: session.item.token,
    revision: session.item.revision,
    rating: 3,
  });
  db.close();

  // 3. 将评分后的主库转为非 WAL，并换回评分前的非 WAL 历史库（删除 fts.sqlite 避免干扰）
  const mainFile = join(libraryDir, 'library.sqlite');
  const histFile = join(libraryDir, 'history.sqlite');
  convertToNonWal(mainFile);
  fs.rmSync(join(libraryDir, 'fts.sqlite'), { force: true });
  fs.rmSync(join(libraryDir, 'fts.sqlite-wal'), { force: true });
  fs.rmSync(join(libraryDir, 'fts.sqlite-shm'), { force: true });
  fs.copyFileSync(preGradeHist, histFile);
  for (const suffix of ['-wal', '-shm', '-journal']) {
    fs.rmSync(histFile + suffix, { force: true });
  }

  // 验证两库各自都是合法非 WAL SQLite
  assertValidStandaloneSqlite(mainFile);
  assertValidStandaloneSqlite(histFile);

  const origMain = snapshotFile(mainFile);
  const origHist = snapshotFile(histFile);
  const origEntries = fs.readdirSync(libraryDir).sort();

  // 4a. 经预检识别错配，原件 0 字节变化
  assert.equal(inconsistentHistory(libraryDir), true);
  assertByteIdentical(mainFile, origMain, 'inconsistentHistory 后的 library.sqlite');
  assertByteIdentical(histFile, origHist, 'inconsistentHistory 后的 history.sqlite');

  // 4b. 绕过预检直接打开 new Repository(libraryDir) —— 必须拒绝且主/历史库 0 字节变化
  assert.throws(() => new Repository(libraryDir), /不匹配/);
  assertByteIdentical(mainFile, origMain, '绕过预检 new Repository 后的 library.sqlite');
  assertByteIdentical(histFile, origHist, '绕过预检 new Repository 后的 history.sqlite');
  assert.deepEqual(fs.readdirSync(libraryDir).sort(), origEntries, '拒绝打开后不得生成 -wal/-shm/fts.sqlite 等副作用文件');

  // 4c. 绕过预检直接打开 openLibraryV48 —— 必须拒绝且主/历史库 0 字节变化
  await assert.rejects(() => openLibraryV48(libraryDir, upgradeDir), /不匹配/);
  assertByteIdentical(mainFile, origMain, '绕过预检 openLibraryV48 后的 library.sqlite');
  assertByteIdentical(histFile, origHist, '绕过预检 openLibraryV48 后的 history.sqlite');

  // 4d. 绕过预检经 Worker/DatabaseClient 尝试打开编辑/评分/同步 —— 必须失败拦截且原件 0 字节变化
  const workerPath = join(__dirname, '..', 'dist', 'worker.cjs');
  const worker = new Worker(workerPath, {
    workerData: { libraryDir, trashDir: join(root, 'source', 'trash'), expectedSchema: 48, contentSync: true },
  });
  const fatalMessage = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('worker timeout')), 8000);
    worker.once('message', msg => {
      clearTimeout(timer);
      resolve(msg);
    });
    worker.once('error', err => {
      clearTimeout(timer);
      resolve({ fatal: err.message });
    });
  });
  await worker.terminate();
  assert.match(String(fatalMessage.fatal || ''), /不匹配/, 'Worker 绕过预检也必须拒绝打开错配库，阻止编辑、评分与同步');
  assertByteIdentical(mainFile, origMain, 'Worker 拒绝打开后的 library.sqlite');
  assertByteIdentical(histFile, origHist, 'Worker 拒绝打开后的 history.sqlite');

  // 4e. 确认未补造缺失历史（history.sqlite 中 review_log 仍为 0）
  {
    const rawHist = new DatabaseSync(histFile, { readOnly: true });
    try {
      assert.equal(rawHist.prepare('SELECT count(*) AS n FROM review_log').get().n, 0, '不得补造缺失的评分历史');
    } finally {
      rawHist.close();
    }
  }

  // 5. 只读恢复报告可读取完好卡片、导出校验通过的附件、独立列出历史，且原件 0 字节变化
  const reportHtml = await writeRecoveryReport(libraryDir, exportDir);
  const html = fs.readFileSync(reportHtml, 'utf8');
  assert.match(html, /非WAL错配卡/);
  assert.match(html, /错配测试答案/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, new RegExp(assetId));
  const exportedAsset = join(dirname(reportHtml), 'assets', `${assetId}.txt`);
  assert.equal(sha256(fs.readFileSync(exportedAsset)), assetId, '只读恢复导出的附件 SHA-256 必须与原件一致');
  assertByteIdentical(mainFile, origMain, '只读恢复导出后的 library.sqlite');
  assertByteIdentical(histFile, origHist, '只读恢复导出后的 history.sqlite');

  // 6. 缺少 history.sqlite 时，预检与绕过预检直开均识别异常，且非 WAL 主库 0 字节变化、不自动补空 history.sqlite
  fs.rmSync(histFile);
  assert.equal(inconsistentHistory(libraryDir), true);
  assert.throws(() => new Repository(libraryDir), /缺少历史日志库文件/);
  assert.equal(fs.existsSync(histFile), false, '缺少历史库时不得补造空 history.sqlite');
  assertByteIdentical(mainFile, origMain, '缺少历史库直开失败后的 library.sqlite');
});

test('L45 带未合并 -wal 的错配样本绕过预检直开也拒绝写入且不触发 checkpoint 改写原件', async t => {
  const root = fs.mkdtempSync(join(tmpdir(), 'kn-l45-dirtywal-'));
  const libraryDir = join(root, 'source', 'library');
  const dirtyDir = join(root, 'dirty', 'library');
  const upgradeDir = join(root, 'upgrade');
  let db;
  t.after(() => {
    if (db?.db?.isOpen) db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  ({ repository: db } = await openLibraryV48(libraryDir, upgradeDir));
  const folderId = db.ensureDefaultFolder();
  const card = db.create({ kind: 'cloze', parentId: folderId, title: 'WAL错配', content: 'A', answer: 'B' }).node;
  const study = await StudyService.create(db);
  study.register(card.id);
  study.setEnabled(card.id, true);
  db.close();

  const preHist = join(root, 'pre-hist.sqlite');
  fs.copyFileSync(join(libraryDir, 'history.sqlite'), preHist);

  // 打开并禁用 autocheckpoint，执行评分使修改停留在 -wal 中，复制出带未合并 -wal 的主库副本
  ({ repository: db } = await openLibraryV48(libraryDir, upgradeDir));
  db.db.exec('PRAGMA wal_autocheckpoint=0;');
  const active = await StudyService.create(db);
  const s = active.start(folderId, 'cards');
  active.grade({ sessionId: s.sessionId, token: s.item.token, revision: s.item.revision, rating: 3 });

  fs.mkdirSync(dirtyDir, { recursive: true });
  fs.copyFileSync(join(libraryDir, 'library.sqlite'), join(dirtyDir, 'library.sqlite'));
  fs.copyFileSync(join(libraryDir, 'library.sqlite-wal'), join(dirtyDir, 'library.sqlite-wal'));
  fs.copyFileSync(preHist, join(dirtyDir, 'history.sqlite'));
  db.close();

  const origMain = snapshotFile(join(dirtyDir, 'library.sqlite'));
  const origWal = snapshotFile(join(dirtyDir, 'library.sqlite-wal'));
  const origHist = snapshotFile(join(dirtyDir, 'history.sqlite'));

  assert.throws(() => new Repository(dirtyDir), /不匹配/);
  assertByteIdentical(join(dirtyDir, 'library.sqlite'), origMain, '带 -wal 错配样本的 library.sqlite');
  assertByteIdentical(join(dirtyDir, 'library.sqlite-wal'), origWal, '带 -wal 错配样本的 library.sqlite-wal');
  assertByteIdentical(join(dirtyDir, 'history.sqlite'), origHist, '带 -wal 错配样本的 history.sqlite');
});

test('L45 旧库缺失新版校验元数据：正常打开不误入只读恢复，建立基准后重开正常且可拦截后续错配', async t => {
  const root = fs.mkdtempSync(join(tmpdir(), 'kn-l45-legacy-'));
  const libraryDir = join(root, 'source', 'library');
  const upgradeDir = join(root, 'upgrade');
  let db;
  t.after(() => {
    if (db?.db?.isOpen) db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  ({ repository: db } = await openLibraryV48(libraryDir, upgradeDir));
  const folderId = db.ensureDefaultFolder();
  const card = db.create({ kind: 'cloze', parentId: folderId, title: '旧库卡', content: '旧正文', answer: '旧答案' }).node;
  const study = await StudyService.create(db);
  study.register(card.id);
  study.setEnabled(card.id, true);
  db.close();

  // 模拟旧库：移除两库的新版配对校验表，并转为非 WAL
  const mainFile = join(libraryDir, 'library.sqlite');
  const histFile = join(libraryDir, 'history.sqlite');
  {
    const m = new DatabaseSync(mainFile);
    m.exec('DROP TABLE library_generation; PRAGMA journal_mode=DELETE;');
    m.close();
    const h = new DatabaseSync(histFile);
    h.exec('DROP TABLE history_generation; PRAGMA journal_mode=DELETE;');
    h.close();
  }

  // 旧库仅缺少新版校验表时，不误报只读恢复
  assert.equal(inconsistentHistory(libraryDir), false);
  ({ repository: db } = await openLibraryV48(libraryDir, upgradeDir));
  assert.equal(db.getNode(card.id).title, '旧库卡');
  const mainGen = db.query('SELECT token FROM main.library_generation WHERE id=1').get();
  const histGen = db.query('SELECT token FROM hist.history_generation WHERE id=1').get();
  assert.ok(mainGen?.token && histGen?.token, '首次打开旧库后应建立配对校验基准');
  assert.deepEqual(Buffer.from(mainGen.token), Buffer.from(histGen.token));
  db.close();

  // 升级后重开仍正常
  assert.equal(inconsistentHistory(libraryDir), false);
  const preHist = join(root, 'legacy-pre-grade-hist.sqlite');
  fs.copyFileSync(histFile, preHist);
  convertToNonWal(preHist);

  // 建立基准后评分，再制造非 WAL 错配 -> 必须拦截且 0 字节修改
  ({ repository: db } = await openLibraryV48(libraryDir, upgradeDir));
  const active = await StudyService.create(db);
  const s = active.start(folderId, 'cards');
  active.grade({ sessionId: s.sessionId, token: s.item.token, revision: s.item.revision, rating: 3 });
  db.close();

  convertToNonWal(mainFile);
  fs.copyFileSync(preHist, histFile);
  for (const suffix of ['-wal', '-shm', '-journal']) fs.rmSync(histFile + suffix, { force: true });
  const snapMain = snapshotFile(mainFile);
  const snapHist = snapshotFile(histFile);

  assert.equal(inconsistentHistory(libraryDir), true);
  assert.throws(() => new Repository(libraryDir), /不匹配/);
  assertByteIdentical(mainFile, snapMain, '建立基准后错配的 library.sqlite');
  assertByteIdentical(histFile, snapHist, '建立基准后错配的 history.sqlite');
});

test('L45 缺失 fts.sqlite 时自动重建全文搜索索引且不丢数据', async t => {
  const root = fs.mkdtempSync(join(tmpdir(), 'kn-l45-fts-'));
  const libraryDir = join(root, 'source', 'library');
  const upgradeDir = join(root, 'upgrade');
  let db;
  t.after(() => {
    if (db?.db?.isOpen) db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  ({ repository: db } = await openLibraryV48(libraryDir, upgradeDir));
  const folderId = db.ensureDefaultFolder();
  const c1 = db.create({
    kind: 'material',
    parentId: folderId,
    title: '拓扑空间基础',
    content: '紧致性与豪斯多夫公理的等价刻画',
    answer: '',
  }).node;
  const c2 = db.create({
    kind: 'cloze',
    parentId: folderId,
    title: 'SQLite WAL 校验',
    content: 'Trigram index rebuild verification token_l45_alpha',
    answer: '完整重建不丢数据',
  }).node;
  db.close();

  // 删除 fts.sqlite 及其附属文件
  for (const name of ['fts.sqlite', 'fts.sqlite-wal', 'fts.sqlite-shm']) {
    fs.rmSync(join(libraryDir, name), { force: true });
  }
  assert.equal(fs.existsSync(join(libraryDir, 'fts.sqlite')), false);

  // 重开自动重建 fts.sqlite
  ({ repository: db } = await openLibraryV48(libraryDir, upgradeDir));
  assert.equal(fs.existsSync(join(libraryDir, 'fts.sqlite')), true);
  assert.deepEqual(
    db.search('豪斯多夫').map(r => r.id),
    [c1.id],
  );
  assert.deepEqual(
    db.search('token_l45_alpha').map(r => r.id),
    [c2.id],
  );
  assert.equal(db.getNode(c1.id).content, '紧致性与豪斯多夫公理的等价刻画');
  assert.equal(db.getNode(c2.id).answer, '完整重建不丢数据');
  db.close();
});

test('L45 两卡共享同一附件 + 关系 + 评分与撤销 + 冲突 + 保留版本 -> 整库导出并在空环境恢复全量一致', async t => {
  const root = fs.mkdtempSync(join(tmpdir(), 'kn-l45-roundtrip-'));
  const sourceRoot = join(root, 'source');
  const libraryDir = join(sourceRoot, 'library');
  const peerDir = join(root, 'peer', 'library');
  const upgradeDir = join(root, 'upgrade');
  const exportDir = join(root, 'export-out');
  const emptyState = join(root, 'empty-env', 'state');
  const emptyData = join(root, 'empty-env', 'data');
  fs.mkdirSync(exportDir, { recursive: true });
  let db;
  let peerDb;
  let restored;
  t.after(() => {
    for (const handle of [restored, peerDb, db]) {
      if (handle?.db?.isOpen) handle.close();
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  // 1. 建库并写入两张卡共享同一按内容去重附件 + 另一旧附件（后续仅由保留版本引用）
  ({ repository: db } = await openLibraryV48(libraryDir, upgradeDir));
  const folderId = db.ensureDefaultFolder();

  const sharedBytes = Buffer.from('L45-shared-binary-asset-两卡共引-0123456789');
  const sharedAssetId = sha256(sharedBytes);
  const sharedRel = buildAssetRelativePath(sharedAssetId, 'shared-diagram.png');
  fs.mkdirSync(dirname(join(libraryDir, 'assets', sharedRel)), { recursive: true });
  fs.writeFileSync(join(libraryDir, 'assets', sharedRel), sharedBytes);
  db.registerAsset({
    id: sharedAssetId,
    relativePath: sharedRel,
    mime: 'image/png',
    size: sharedBytes.length,
    filename: 'shared-diagram.png',
  });

  const archivedOnlyBytes = Buffer.from('L45-historical-only-asset-仅旧版本引用');
  const archivedOnlyId = sha256(archivedOnlyBytes);
  const archivedOnlyRel = buildAssetRelativePath(archivedOnlyId, 'old-version.bin');
  fs.mkdirSync(dirname(join(libraryDir, 'assets', archivedOnlyRel)), { recursive: true });
  fs.writeFileSync(join(libraryDir, 'assets', archivedOnlyRel), archivedOnlyBytes);
  db.registerAsset({
    id: archivedOnlyId,
    relativePath: archivedOnlyRel,
    mime: 'application/octet-stream',
    size: archivedOnlyBytes.length,
    filename: 'old-version.bin',
  });

  const cardA = db.create({
    kind: 'cloze',
    parentId: folderId,
    title: '卡片A',
    content: `共享图A ![[asset:${sharedAssetId}]] 旧附件 ![[asset:${archivedOnlyId}]]`,
    answer: '答案A',
  }).node;
  const cardB = db.create({
    kind: 'cloze',
    parentId: folderId,
    title: '卡片B',
    content: `共享图B ![[asset:${sharedAssetId}]]`,
    answer: '答案B',
  }).node;
  const conflictCard = db.create({
    kind: 'cloze',
    parentId: folderId,
    title: '冲突卡C',
    content: '初始共同正文',
    answer: '答案C',
  }).node;

  // 创建结构关系（related + memory 先修）
  const relations = new CardRelations(db);
  relations.addRelated(cardA.id, cardB.id);
  relations.addPrerequisite(cardA.id, cardB.id);

  // 保存保留版本：单文件快照 + 手动存档（包含 archivedOnlyId）
  await saveBeforeRestore(libraryDir);
  const manualArchive = await createArchive(libraryDir, 'manual');

  // 编辑 cardA 使其不再直接引用 archivedOnlyId，仅保留对 sharedAssetId 的引用
  db.save({
    id: cardA.id,
    revision: db.getNode(cardA.id).revision,
    content: `更新后共享图A ![[asset:${sharedAssetId}]]`,
    answer: '答案A',
  });

  // 制造真实的同卡分叉冲突（含冲突未采用版本的专属附件）以及已裁决冲突记录文件
  const conflictAssetBytes = Buffer.from('L45-conflict-branch-asset');
  const conflictAssetId = sha256(conflictAssetBytes);
  const conflictAssetRel = buildAssetRelativePath(conflictAssetId, 'conflict-only.bin');
  fs.mkdirSync(dirname(join(libraryDir, 'assets', conflictAssetRel)), { recursive: true });
  fs.writeFileSync(join(libraryDir, 'assets', conflictAssetRel), conflictAssetBytes);
  db.registerAsset({
    id: conflictAssetId,
    relativePath: conflictAssetRel,
    mime: 'application/octet-stream',
    size: conflictAssetBytes.length,
    filename: 'conflict-only.bin',
  });

  // 构造对端副本以产生真实 ContentJournal 冲突
  fs.cpSync(libraryDir, peerDir, { recursive: true });
  peerDb = new Repository(peerDir);
  const localJournal = new ContentJournal(db);
  const peerJournal = new ContentJournal(peerDb);
  localJournal.captureDirty();
  peerJournal.captureDirty();
  db.save({
    id: conflictCard.id,
    revision: db.getNode(conflictCard.id).revision,
    content: '本机编辑版本',
    answer: '答案C',
  });
  peerDb.save({
    id: conflictCard.id,
    revision: peerDb.getNode(conflictCard.id).revision,
    content: `对端冲突版本 ![[asset:${conflictAssetId}]]`,
    answer: '答案C',
  });
  localJournal.captureDirty();
  localJournal.receive(peerJournal.captureDirty());
  assert.notEqual(localJournal.apply(conflictCard.id).status, 'applied');
  const expectedConflictVersions = localJournal
    .listConflicts()
    .find(item => item.nodeId === conflictCard.id)
    .versions.map(v => v.id)
    .sort();
  assert.equal(expectedConflictVersions.length, 2);
  peerDb.close();

  const conflictDir = join(sourceRoot, 'sync', 'conflicts');
  fs.mkdirSync(conflictDir, { recursive: true });
  fs.writeFileSync(join(conflictDir, 'content-history.jsonl'), '{"nodeId":"c","title":"历史裁决记录"}\n');

  // 2. 评分 + 撤销 + 再评分（保留撤销记录与有效排程）
  const study = await StudyService.create(db);
  study.register(cardA.id);
  study.setEnabled(cardA.id, true);
  study.register(cardB.id);
  study.setEnabled(cardB.id, true);
  const session1 = study.start(folderId, 'cards');
  const firstId = session1.item.id;
  study.grade({
    sessionId: session1.sessionId,
    token: session1.item.token,
    revision: session1.item.revision,
    rating: 2,
  });
  study.undo();
  const session2 = study.start(folderId, 'cards');
  study.grade({
    sessionId: session2.sessionId,
    token: session2.item.token,
    revision: session2.item.revision,
    rating: 3,
  });

  // 记录导出前基线
  const expectedRelations = db
    .query('SELECT parent_id, child_id, kind FROM card_relations ORDER BY parent_id, child_id, kind')
    .all();
  const expectedReviewCards = db
    .query('SELECT node_id, algorithm, algorithm_version, state, due_at, enabled, reps, lapses FROM review_cards ORDER BY node_id')
    .all();
  const expectedReviewLog = db
    .query('SELECT event_id, node_id, reviewed_at, rating, algorithm_version, undone_at FROM review_log ORDER BY reviewed_at, event_id')
    .all();
  assert.equal(expectedReviewLog.length, 2, '应包含 1 条已撤销记录与 1 条有效评分记录');
  assert.ok(expectedReviewLog.some(r => r.undone_at !== null && r.node_id === firstId));
  assert.ok(expectedReviewLog.some(r => r.undone_at === null));
  const expectedFileSnapshots = db.fileSnapshotList().map(item => item.id);
  const expectedArchiveIds = (await versions(archiveRoot(libraryDir))).map(v => v.id);
  assert.ok(expectedArchiveIds.includes(manualArchive.id));

  // 3. 整库导出 .kn 包，随后隔离删除原库目录，模拟完全空白环境恢复
  const knPackage = await writeBackupPackage(libraryDir, 'L45完整验证库', exportDir, () => {});
  assert.ok(knPackage.endsWith('.kn'));
  db.close();
  fs.rmSync(sourceRoot, { recursive: true, force: true, maxRetries: 5 });
  assert.equal(fs.existsSync(sourceRoot), false);

  // 4. 在空环境仅用整库包恢复
  const { created: entry } = await importLibraryAsNew(emptyState, emptyData, knPackage);
  assert.equal(entry.syncEnabled, false, '独立恢复的新库普通同步必须默认关闭');
  const restoredDir = resolveLibraryPaths(emptyData, entry).libraryDir;

  ({ repository: restored } = await openLibraryV48(restoredDir, join(root, 'empty-env', 'upgrade')));

  // 核对内容、共享附件引用与去重 SHA-256
  assert.equal(restored.getNode(cardA.id).content, `更新后共享图A ![[asset:${sharedAssetId}]]`);
  assert.equal(restored.getNode(cardB.id).content, `共享图B ![[asset:${sharedAssetId}]]`);
  const sharedRefs = restored
    .query('SELECT node_id FROM node_assets WHERE asset_id=? ORDER BY node_id')
    .all(sharedAssetId)
    .map(r => r.node_id);
  assert.deepEqual(sharedRefs, [cardA.id, cardB.id].sort(), '两张卡必须共同引用同一去重附件');
  assert.equal(
    sha256(fs.readFileSync(join(restoredDir, 'assets', sharedRel))),
    sharedAssetId,
    '共享附件 SHA-256 必须一致',
  );
  assert.equal(
    sha256(fs.readFileSync(join(restoredDir, 'assets', conflictAssetRel))),
    conflictAssetId,
    '未裁决冲突方附件 SHA-256 必须一致',
  );

  // 核对关系、排程、评分及撤销历史
  assert.deepEqual(
    restored.query('SELECT parent_id, child_id, kind FROM card_relations ORDER BY parent_id, child_id, kind').all(),
    expectedRelations,
  );
  assert.deepEqual(
    restored
      .query('SELECT node_id, algorithm, algorithm_version, state, due_at, enabled, reps, lapses FROM review_cards ORDER BY node_id')
      .all(),
    expectedReviewCards,
  );
  assert.deepEqual(
    restored
      .query('SELECT event_id, node_id, reviewed_at, rating, algorithm_version, undone_at FROM review_log ORDER BY reviewed_at, event_id')
      .all(),
    expectedReviewLog,
  );

  // 核对未裁决冲突双方与历史裁决文件
  const restoredConflictVersions = new ContentJournal(restored)
    .listConflicts()
    .find(item => item.nodeId === conflictCard.id)
    .versions.map(v => v.id)
    .sort();
  assert.deepEqual(restoredConflictVersions, expectedConflictVersions);
  assert.equal(
    fs.readFileSync(join(entry.path, 'sync', 'conflicts', 'content-history.jsonl'), 'utf8'),
    '{"nodeId":"c","title":"历史裁决记录"}\n',
  );

  // 核对保留版本（单文件快照 + 手动存档及其仅旧版引用的附件）
  assert.deepEqual(
    restored.fileSnapshotList().map(item => item.id),
    expectedFileSnapshots,
  );
  const restoredArchives = await versions(archiveRoot(restoredDir));
  assert.deepEqual(
    restoredArchives.map(v => v.id),
    expectedArchiveIds,
  );
  await unpackArchive(restoredDir, manualArchive.id, async folder => {
    const oldAssetPath = join(folder, 'library', 'assets', archivedOnlyRel);
    assert.equal(sha256(fs.readFileSync(oldAssetPath)), archivedOnlyId, '保留版本中的旧附件 SHA-256 必须一致');
  });
  restored.close();
});
