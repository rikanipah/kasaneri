/** 首轮自动接收：无代次的非空卡片库拒绝祖先为 null 的强制基准，纯空库自动接收，显式确认 adopt 允许覆盖。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');
const { openLibraryV48, Repository, createArchive, unpackArchive, restoreSnapshot, distributeRestore,
  createRestoreChannel } = require('../dist/storage-test.cjs');

async function freshLibrary(root, name, withCard) {
  const dir = join(root, name, 'library');
  const { repository } = await openLibraryV48(dir, join(root, 'upgrade-' + name));
  try {
    const id = withCard
      ? repository.create({ kind: 'topic', title: '本机卡', content: name === 'source' ? '基准原文' : '本机原文', parentId: repository.ensureDefaultFolder() }).node.id
      : null;
    return { dir, id };
  } finally {
    repository.close();
  }
}

test('首轮自动接收：无代次非空卡片库拒绝 force 祖先 null，空库与确认 adopt 允许', { timeout: 45000 }, async t => {
  const root = fs.mkdtempSync(join(tmpdir(), 'kn-first-contact-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const shared = randomUUID();
  const source = await freshLibrary(root, 'source', true);
  const archived = await createArchive(source.dir, 'force');
  await unpackArchive(source.dir, archived.id, folder =>
    restoreSnapshot(folder, source.dir, async () => {}, distributeRestore(shared, undefined, true)));
  const offer = JSON.parse(fs.readFileSync(join(source.dir, 'recovery.json')));
  assert.equal(offer.force, true);
  assert.deepEqual(offer.parents, [null], '首轮强制基准的祖先必须为 null');
  const sender = createRestoreChannel(() => source.dir, assert.fail, assert.fail);
  const read = offset => sender.read(shared, offer.generation, null, offset);

  // 无代次非空卡片库：未确认 adopt 的自动接收必须拒绝，原卡与代次保持不变。
  const nonEmpty = await freshLibrary(root, 'nonempty', true);
  let applied = false;
  const rejectChannel = createRestoreChannel(() => nonEmpty.dir, async () => {
    applied = true;
  }, assert.fail);
  await assert.rejects(rejectChannel.receive(shared, null, read, () => {}), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /无法确认本机/);
    return true;
  });
  assert.equal(applied, false, '拒绝时不得进入换库');
  assert.equal(fs.existsSync(join(nonEmpty.dir, 'recovery.json')), false, '拒绝时不得写入强制分发记录');
  const kept = new Repository(nonEmpty.dir);
  try {
    assert.equal(kept.getNode(nonEmpty.id).content, '本机原文');
    assert.equal(kept.getSetting('localRestoreGeneration') ?? null, null);
  } finally {
    kept.close();
  }

  // 纯空新库：无代次且 0 张卡，自动接收允许并落地基准。
  const empty = await freshLibrary(root, 'empty', false);
  const emptyDone = Promise.withResolvers();
  const emptyChannel = createRestoreChannel(() => empty.dir, async (key, received) => {
    await restoreSnapshot(received.folder, empty.dir, async () => {}, distributeRestore(key, received));
    emptyDone.resolve();
  }, emptyDone.reject);
  assert.equal(await emptyChannel.receive(shared, null, read, () => {}), true);
  await emptyDone.promise;
  assert.equal(JSON.parse(fs.readFileSync(join(empty.dir, 'recovery.json'))).generation, offer.generation);
  const filled = new Repository(empty.dir);
  try {
    assert.equal(filled.getNode(source.id).content, '基准原文');
    assert.equal(filled.getSetting('localRestoreGeneration'), offer.generation);
  } finally {
    filled.close();
  }

  // 非空无代次库：用户显式确认 adopt 后允许覆盖。
  const adoptDone = Promise.withResolvers();
  const adoptChannel = createRestoreChannel(() => nonEmpty.dir, async (key, received) => {
    await restoreSnapshot(received.folder, nonEmpty.dir, async () => {}, distributeRestore(key, received));
    adoptDone.resolve();
  }, adoptDone.reject);
  assert.equal(await adoptChannel.receive(shared, null, read, () => {}, { adopt: true }), true);
  await adoptDone.promise;
  assert.equal(JSON.parse(fs.readFileSync(join(nonEmpty.dir, 'recovery.json'))).generation, offer.generation);
  const replaced = new Repository(nonEmpty.dir);
  try {
    assert.equal(replaced.getNode(source.id).content, '基准原文');
    assert.equal(replaced.getSetting('localRestoreGeneration'), offer.generation);
  } finally {
    replaced.close();
  }
});
