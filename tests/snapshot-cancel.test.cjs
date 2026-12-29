const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { Repository, writeSnapshot, validateSnapshot } = require('../dist/storage-test.cjs');

const ATTACHMENTS = 17;
const BATCH_SIZE = 8;

function countFiles(directory) {
  return fs
    .readdirSync(directory, { withFileTypes: true })
    .reduce((n, entry) => n + (entry.isDirectory() ? countFiles(join(directory, entry.name)) : 1), 0);
}

test('cancelling a snapshot waits for the active copy batch, cleans staging, keeps the library readable and retries', async t => {
  const root = fs.mkdtempSync(join(tmpdir(), 'kasaneri-snapshot-cancel-'));
  const live = join(root, 'library');
  const dest = join(root, 'out');
  const db = new Repository(live);
  const open = [db];
  const realCopyFile = fsp.copyFile;
  let pendingCopies = 0;
  let maxPendingCopies = 0;
  t.after(() => {
    fsp.copyFile = realCopyFile;
    for (const repo of open) if (repo.db.isOpen) repo.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });

  const folder = db.create({ kind: 'folder', title: 'Cancel Fixture' }).node;
  const attachments = [];
  for (let i = 0; i < ATTACHMENTS; i++) {
    const bytes = Buffer.from(`synthetic-attachment-${i}`);
    const id = createHash('sha256').update(bytes).digest('hex');
    const filename = `file-${i}.bin`;
    const relativePath = `${id.slice(0, 2)}/${id}/${filename}`;
    const file = join(db.dataDir, 'assets', relativePath);
    fs.mkdirSync(dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
    db.registerAsset({ id, filename, mime: 'application/octet-stream', size: bytes.length, relativePath });
    attachments.push({ id, relativePath, bytes });
  }

  fsp.copyFile = async (...args) => {
    pendingCopies++;
    maxPendingCopies = Math.max(maxPendingCopies, pendingCopies);
    try {
      await new Promise(resolve => setTimeout(resolve, 10));
      return await realCopyFile(...args);
    } finally {
      pendingCopies--;
    }
  };
  const cancel = new Error('snapshot cancelled');
  let checks = 0;
  let rejectedPending = -1;
  const check = () => {
    checks++;
    // 第九次检查是第二批的首个文件：第一批已复制，第二批其余文件仍在进行。
    if (checks === BATCH_SIZE + 1) throw cancel;
  };
  await assert.rejects(
    writeSnapshot(live, dest, undefined, check).catch(error => {
      rejectedPending = pendingCopies;
      throw error;
    }),
    error => error === cancel,
  );
  assert.equal(checks, BATCH_SIZE * 2, 'second batch was fully started and awaited before cancellation surfaced');
  assert.ok(maxPendingCopies > 1, 'copy tasks ran concurrently in one batch');
  assert.equal(rejectedPending, 0, 'no batch copy still runs when writeSnapshot rejects');
  assert.equal(pendingCopies, 0);
  fsp.copyFile = realCopyFile;

  // 暂存目录已清理，目标目录没有残留或误发布的快照。
  assert.deepEqual(fs.readdirSync(dest), []);

  // 原库仍可读，节点与 17 个附件保持原样。
  db.close();
  const reopened = new Repository(live);
  open.push(reopened);
  assert.equal(reopened.getNode(folder.id).title, 'Cancel Fixture');
  assert.equal(reopened.query('SELECT count(*) n FROM assets').get().n, ATTACHMENTS);
  for (const { id, relativePath, bytes } of attachments) {
    assert.ok(reopened.getAsset(id));
    assert.deepEqual(fs.readFileSync(join(live, 'assets', relativePath)), bytes);
  }

  // 去掉取消后重试成功，快照完整包含全部附件。
  let retryChecks = 0;
  const snapshot = await writeSnapshot(live, dest, undefined, () => {
    retryChecks++;
  });
  assert.ok(retryChecks > 0);
  const library = await validateSnapshot(snapshot);
  assert.equal(fs.readdirSync(dest).length, 1);
  assert.equal(countFiles(join(library, 'assets')), ATTACHMENTS);
  for (const { relativePath, bytes } of attachments) {
    assert.deepEqual(fs.readFileSync(join(library, 'assets', relativePath)), bytes);
  }
});
