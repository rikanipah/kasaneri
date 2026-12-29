/** 验证工作库附件按 assets/哈希前两位/完整 SHA-256/原始文件名 分目录存储、去重、长路径、旧版兼容、同步收发与整库还原。 */
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHash } = require('node:crypto');
const { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const {
  Repository,
  importAsset,
  ContentAssets,
  localContentAsset,
  createArchive,
  unpackArchive,
  restoreSnapshot,
  writeBackupPackage,
  importLibraryAsNew,
  buildAssetRelativePath,
  isValidAssetRelativePath,
  safeAssetFilename,
} = require('../dist/storage-test.cjs');

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function listFiles(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

test('附件路径规则：清洗保留名与超长文件名，兼容旧版一/二级路径并拒绝越界路径', () => {
  const id = 'ab' + '0123456789abcdef'.repeat(3) + '0123456789abcd';
  assert.equal(id.length, 64);
  assert.equal(buildAssetRelativePath(id, '第1讲 微积分.mp4'), `ab/${id}/第1讲 微积分.mp4`);
  assert.equal(safeAssetFilename('CON.mp4'), '_CON.mp4');
  assert.equal(safeAssetFilename('nul'), '_nul');
  assert.equal(safeAssetFilename('report.pdf...  '), 'report.pdf');
  assert.equal(safeAssetFilename('???'), '___');
  assert.equal(safeAssetFilename('...'), 'file');

  const longName = '超长视频课程标题'.repeat(30) + '.mp4';
  const safeLong = safeAssetFilename(longName);
  assert.ok(safeLong.endsWith('.mp4'));
  assert.ok(safeLong.length <= 80);
  assert.ok(Buffer.byteLength(safeLong, 'utf8') <= 160);
  assert.ok(isValidAssetRelativePath(id, `ab/${id}/${safeLong}`));

  assert.equal(isValidAssetRelativePath(id, `${id}.png`), true);
  assert.equal(isValidAssetRelativePath(id, id), true);
  assert.equal(isValidAssetRelativePath(id, `ab/${id}.png`), true);
  assert.equal(isValidAssetRelativePath(id, `ab/${id}/video.mp4`), true);

  assert.equal(isValidAssetRelativePath(id, `cd/${id}/video.mp4`), false);
  assert.equal(isValidAssetRelativePath(id, `ab/${'ff'.repeat(32)}/video.mp4`), false);
  assert.equal(isValidAssetRelativePath(id, `ab/${id}/sub/video.mp4`), false);
  assert.equal(isValidAssetRelativePath(id, `ab/${id}/CON.mp4`), false);
  assert.equal(isValidAssetRelativePath(id, `ab/${id}/bad.`), false);
  assert.equal(isValidAssetRelativePath(id, `../${id}.png`), false);
});

test('同名不同内容独立存放、同内容不同名同库去重，跨库完全独立', t => {
  const root = mkdtempSync(join(tmpdir(), 'kn-asset-layout-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const srcA = join(root, 'src-a');
  const srcB = join(root, 'src-b');
  mkdirSync(srcA);
  mkdirSync(srcB);
  const video1 = Buffer.from('FAKE-MP4-CONTENT-ONE-' + 'x'.repeat(2048));
  const video2 = Buffer.from('FAKE-MP4-CONTENT-TWO-' + 'y'.repeat(2048));
  const f1 = join(srcA, '课程录像.mp4');
  const f2 = join(srcB, '课程录像.mp4');
  const f1Copy = join(srcB, '另一份名字.mp4');
  writeFileSync(f1, video1);
  writeFileSync(f2, video2);
  writeFileSync(f1Copy, video1);

  const lib1Dir = join(root, 'lib1', 'library');
  const lib2Dir = join(root, 'lib2', 'library');
  const db1 = new Repository(lib1Dir, join(root, 'lib1', 'trash'));
  const db2 = new Repository(lib2Dir, join(root, 'lib2', 'trash'));
  try {
    const a1 = importAsset(db1, f1);
    const a2 = importAsset(db1, f2);
    const a1Dup = importAsset(db1, f1Copy);
    const h1 = sha256(video1);
    const h2 = sha256(video2);

    assert.equal(a1.id, h1);
    assert.equal(a2.id, h2);
    assert.notEqual(a1.id, a2.id);
    assert.equal(a1.relativePath, `${h1.slice(0, 2)}/${h1}/课程录像.mp4`);
    assert.equal(a2.relativePath, `${h2.slice(0, 2)}/${h2}/课程录像.mp4`);
    // 同内容不同名复用同一条记录与同一个文件
    assert.equal(a1Dup.id, h1);
    assert.equal(a1Dup.relativePath, a1.relativePath);
    assert.equal(listFiles(join(lib1Dir, 'assets')).length, 2);
    assert.deepEqual(readFileSync(join(lib1Dir, 'assets', ...a1.relativePath.split('/'))), video1);
    assert.deepEqual(readFileSync(join(lib1Dir, 'assets', ...a2.relativePath.split('/'))), video2);

    // 跨库独立存放：移走 lib1 后 lib2 仍可读
    const b1 = importAsset(db2, f1);
    assert.equal(b1.relativePath, a1.relativePath);
  } finally {
    db1.close();
  }
  rmSync(join(root, 'lib1'), { recursive: true, force: true });
  try {
    const stored = db2.getAsset(sha256(video1));
    assert.ok(stored);
    assert.deepEqual(readFileSync(join(lib2Dir, 'assets', ...stored.relativePath.split('/'))), video1);
  } finally {
    db2.close();
  }
});

test('长路径附件、旧版扁平附件兼容、同步收发、整库导入、目录还原与回收站清理', async t => {
  const root = mkdtempSync(join(tmpdir(), 'kn-asset-e2e-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const inbox = join(root, 'inbox');
  mkdirSync(inbox);
  const longBytes = Buffer.from('LONG-PATH-VIDEO-DATA-' + 'z'.repeat(1024));
  // POSIX 的 NAME_MAX 按字节计算；保留 128 字符长的多语言文件名与原来的截断覆盖。
  const stem = process.platform === 'win32' ? '超长名称视频课件'.repeat(16) : '超长名称视频课件'.repeat(7) + 'a'.repeat(72);
  assert.equal(stem.length, 128);
  const longSrc = join(inbox, stem + '.mp4');
  writeFileSync(longSrc, longBytes);

  const unusedBytes = Buffer.from('UNUSED-TRASH-SAMPLE-DATA');
  const unusedSrc = join(inbox, '待清理附件.pdf');
  writeFileSync(unusedSrc, unusedBytes);

  const libA = join(root, 'a', 'library');
  const trashA = join(root, 'a', 'trash');
  const libB = join(root, 'b', 'library');
  const dbA = new Repository(libA, trashA);
  const dbB = new Repository(libB, join(root, 'b', 'trash'));
  try {
    const defA = dbA.ensureDefaultFolder();
    const longAsset = importAsset(dbA, longSrc);
    assert.ok(longAsset.relativePath.startsWith(`${longAsset.id.slice(0, 2)}/${longAsset.id}/`));
    assert.ok(longAsset.relativePath.endsWith('.mp4'));
    assert.ok(longAsset.relativePath.split('/')[2].length <= 80);

    // 注册一份旧版扁平路径附件，验证与新分目录附件共存
    const legacyBytes = Buffer.from('LEGACY-FLAT-IMAGE-BYTES');
    const legacyId = sha256(legacyBytes);
    const legacyRel = `${legacyId}.png`;
    mkdirSync(join(libA, 'assets'), { recursive: true });
    writeFileSync(join(libA, 'assets', legacyRel), legacyBytes);
    dbA.registerAsset({
      id: legacyId,
      filename: 'legacy.png',
      mime: 'image/png',
      size: legacyBytes.length,
      relativePath: legacyRel,
    });

    const unusedAsset = importAsset(dbA, unusedSrc);
    const card = dbA.create({
      parentId: defA,
      kind: 'cloze',
      title: '含新旧附件卡片',
      content: `![[asset:${longAsset.id}]] ![[asset:${legacyId}]]`,
      answer: '答案',
    }).node;

    // 1. 同步收发：新分目录附件与旧版扁平附件均可读取并按新布局落盘到对端
    const sender = new ContentAssets(dbA);
    const receiver = new ContentAssets(dbB);
    for (const [assetId, expectedBytes] of [
      [longAsset.id, longBytes],
      [legacyId, legacyBytes],
    ]) {
      assert.ok(localContentAsset(dbA, assetId));
      const chunk = sender.read(assetId, 0);
      assert.ok(chunk);
      assert.deepEqual(receiver.receive(assetId, chunk), { nextOffset: expectedBytes.length, done: true });
      const recvAsset = dbB.getAsset(assetId);
      assert.ok(recvAsset);
      assert.ok(recvAsset.relativePath.startsWith(`${assetId.slice(0, 2)}/${assetId}/`));
      assert.deepEqual(readFileSync(join(libB, 'assets', ...recvAsset.relativePath.split('/'))), expectedBytes);
      assert.ok(localContentAsset(dbB, assetId));
    }

    // 2. 回收站清理未引用分目录附件并自动清掉空哈希目录，恢复后重新可读
    const trashed = dbA.trashUnusedAssets();
    assert.equal(trashed.moved, 1);
    assert.equal(existsSync(join(libA, 'assets', ...unusedAsset.relativePath.split('/'))), false);
    assert.equal(existsSync(join(libA, 'assets', unusedAsset.id.slice(0, 2), unusedAsset.id)), false);
    assert.equal(dbA.restoreAsset(unusedAsset.id), true);
    assert.deepEqual(readFileSync(join(libA, 'assets', ...unusedAsset.relativePath.split('/'))), unusedBytes);

    // 3. 库内存档与目录还原
    const v1 = await createArchive(libA, 'manual');
    dbA.save({ id: card.id, revision: card.revision, content: '已清空附件引用', answer: '新答案' });

    // 4. 整库导出与独立导入
    const pkgFile = await writeBackupPackage(libA, '分目录验收', root, () => {});
    const { created } = await importLibraryAsNew(join(root, 'state-imp'), join(root, 'target-imp'), pkgFile);
    const impLib = join(created.path, 'library');
    const dbImp = new Repository(impLib);
    try {
      const impLong = dbImp.getAsset(longAsset.id);
      const impLegacy = dbImp.getAsset(legacyId);
      assert.equal(impLong.relativePath, longAsset.relativePath);
      assert.equal(impLegacy.relativePath, legacyRel);
      assert.deepEqual(readFileSync(join(impLib, 'assets', ...impLong.relativePath.split('/'))), longBytes);
      assert.deepEqual(readFileSync(join(impLib, 'assets', impLegacy.relativePath)), legacyBytes);
    } finally {
      dbImp.close();
    }

    // 目录还原到 v1
    dbA.close();
    await unpackArchive(libA, v1.id, async folder => {
      await restoreSnapshot(folder, libA, async () => {});
    });
    const dbRestored = new Repository(libA, trashA);
    try {
      const restoredCard = dbRestored.getNode(card.id);
      assert.ok(restoredCard.content.includes(longAsset.id));
      assert.ok(restoredCard.content.includes(legacyId));
      assert.deepEqual(readFileSync(join(libA, 'assets', ...longAsset.relativePath.split('/'))), longBytes);
      assert.deepEqual(readFileSync(join(libA, 'assets', legacyRel)), legacyBytes);
    } finally {
      dbRestored.close();
    }
  } finally {
    try { dbA.close(); } catch {}
    dbB.close();
  }
});
