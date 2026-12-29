const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');
const { openLibraryV48, Repository, createArchive, unpackArchive, restoreSnapshot, distributeRestore,
  createRestoreChannel, forceIndexChanges } = require('../dist/storage-test.cjs');

test('三端跨代重连：落后端跟进，等长离线改写与损坏索引阻止自动覆盖', { timeout: 45000 }, async t => {
  const root = fs.mkdtempSync(join(tmpdir(), 'kn-offline-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const shared = randomUUID();
  const [a, b, c] = ['a', 'b', 'c'].map(key => join(root, key, 'library'));
  const { repository } = await openLibraryV48(a, join(root, 'upgrade'));
  const id = repository.create({ kind: 'topic', title: '测试', content: '原文', parentId: repository.ensureDefaultFolder() }).node.id;
  repository.close();
  const edit = (dir, content) => {
    const db = new Repository(dir);
    try { db.save({ id, revision: db.getNode(id).revision, content, answer: '' }); } finally { db.close(); }
  };
  const offer = dir => JSON.parse(fs.readFileSync(join(dir, 'recovery.json')));
  async function force() {
    const archived = await createArchive(a, 'force');
    await unpackArchive(a, archived.id, folder => restoreSnapshot(folder, a, async () => {}, distributeRestore(shared, undefined, true)));
    return offer(a);
  }
  const first = await force();
  for (const dir of [b,c]) fs.cpSync(a, dir, {recursive:true});
  assert.deepEqual(await forceIndexChanges(b, first), []);
  edit(c, '独有');
  assert.ok((await forceIndexChanges(c, first)).includes('nodes'));
  edit(a, '新版');
  await force();
  const latest = await force();
  assert.ok(latest.parents.includes(first.generation));
  const sender = createRestoreChannel(() => a, assert.fail, assert.fail);
  const read = offset => sender.read(shared, latest.generation, first.generation, offset);
  const blocked = () => createRestoreChannel(() => c, assert.fail, assert.fail).receive(shared,first.generation,read,()=>{});
  await assert.rejects(blocked(), /无法确认本机/);
  assert.equal(offer(c).generation,first.generation);
  const local = new Repository(c);
  try { assert.equal(local.getNode(id).content, '独有'); } finally {local.close();}
  const raceDir = join(root, 'late', 'library');
  fs.cpSync(b, raceDir, { recursive: true });
  const failed = Promise.withResolvers();
  const late = createRestoreChannel(() => raceDir, async (key, received) => {
    await restoreSnapshot(received.folder, raceDir, async () => edit(raceDir, '晚改'), distributeRestore(key, received));
    failed.reject(Error('不应换库'));
  }, failed.resolve);
  await late.receive(shared, first.generation, read, () => {});
  assert.match((await failed.promise).message, /无法确认本机/);
  assert.equal(offer(raceDir).generation, first.generation);
  const done = Promise.withResolvers();
  const receiver = createRestoreChannel(() => b, async (key, received) => {
    await restoreSnapshot(received.folder,b,async()=>{},distributeRestore(key,received));
    done.resolve();
  },done.reject);
  assert.equal(await receiver.receive(shared,first.generation,read,()=>{}),true);
  await done.promise;
  assert.equal(offer(b).generation,latest.generation);
  assert.deepEqual(await forceIndexChanges(b,latest), []);
  const restored = new Repository(b);
  try { assert.equal(restored.getNode(id).content,'新版'); } finally {restored.close();}
  assert.equal(await sender.read(shared,latest.generation,latest.generation,0),null);
  fs.writeFileSync(join(c,'recovery-index.json'),'{');
  await assert.rejects(blocked(), /无法确认本机/);
});

test('强制分块只复用相同块，旧发送端回退，伪造复用被拒绝', async t => {
  const { sendBlock, receiveBlock, blockSize } = require('../dist/storage-test.cjs');
  const root = fs.mkdtempSync(join(tmpdir(), 'kn-blocks-'));
  t.after(() => fs.rmSync(root, {recursive:true,force:true}));
  const old = join(root,'old'), next = join(root,'next');
  const data = Buffer.alloc(blockSize * 2 + 33, 1);
  fs.writeFileSync(old,data);
  data[data.length-1] = 3;
  fs.writeFileSync(next,data);
  const offer = {size:data.length};
  const first = await sendBlock(next,offer,0);
  let transferred = 0;
  const read = async (offset, _parents, _adopt, known) => {
    const result = await sendBlock(next,offer,offset,known);
    transferred += Buffer.from(result.bytes,'base64').length;
    return result;
  };
  const receive = (offset, reader = read) => receiveBlock(reader,first,offset,false,old,offer);
  assert.deepEqual(Buffer.concat(await Promise.all([receive(0),receive(blockSize),receive(2*blockSize)])),data);
  assert.equal(transferred,33);
  assert.deepEqual(await receive(blockSize, offset=>read(offset)),data.subarray(blockSize,2*blockSize));
  assert.equal(transferred,33+blockSize);
  await assert.rejects(receive(blockSize,async()=>({offer,bytes:'',reuse:'0'.repeat(64)})), /完整性/);
  fs.unlinkSync(old);
  assert.deepEqual(await receive(blockSize),data.subarray(blockSize,2*blockSize));
});
