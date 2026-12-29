/** 桌面灾备包由共享 Rust 生成清单、附件与附属摘要，并兼容桌面解包校验。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { createHash } = require('node:crypto');
const {
  openLibraryV48,
  createArchive,
  saveBeforeRestore,
  writeBackupPackage,
  extractLibraryPackage,
  versions,
  archiveRoot,
} = require('../dist/storage-test.cjs');

test('writeBackupPackage 生成 Rust 灾备清单并保留存档摘要与保留快照计数', async t => {
  const root = fs.mkdtempSync(join(tmpdir(), 'kn-rust-package-'));
  const library = join(root, 'source', 'library');
  const out = join(root, 'out');
  fs.mkdirSync(out);
  const { repository: db } = await openLibraryV48(library, join(root, 'upgrade'));
  t.after(() => {
    if (db.db.isOpen) db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });
  const bytes = Buffer.from('rust-pack-asset');
  const hash = createHash('sha256').update(bytes).digest('hex');
  fs.mkdirSync(join(library, 'assets'), { recursive: true });
  fs.writeFileSync(join(library, 'assets', hash), bytes);
  db.registerAsset({
    id: hash,
    relativePath: hash,
    mime: 'application/octet-stream',
    size: bytes.length,
    filename: 'a.bin',
  });
  db.create({
    kind: 'cloze',
    parentId: db.ensureDefaultFolder(),
    title: '打包卡',
    content: `![[asset:${hash}]]`,
    answer: '答案',
  });
  await createArchive(library, 'manual');
  await saveBeforeRestore(library);
  const rows = await versions(archiveRoot(library));
  const archiveHash = createHash('sha256').update(JSON.stringify(rows)).digest('hex');
  db.close();
  const file = await writeBackupPackage(library, '共享打包', out, () => {});
  const extracted = await extractLibraryPackage(file);
  try {
    const manifest = JSON.parse(fs.readFileSync(join(extracted.rootDir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.format, 'library-backup');
    assert.equal(manifest.libraryName, '共享打包');
    assert.equal(manifest.mainSha256, manifest.librarySha256);
    assert.ok(Number.isSafeInteger(manifest.cardCount) && manifest.cardCount >= 2);
    assert.deepEqual(manifest.assetHashes, [
      { id: hash, relativePath: hash, sha256: hash, size: bytes.length },
    ]);
    assert.equal(manifest.archiveHash, archiveHash);
    assert.equal(manifest.retainedCount, 1);
    assert.deepEqual(fs.readFileSync(join(extracted.libraryDir, 'assets', hash)), bytes);
  } finally {
    await extracted.cleanup();
  }
});
