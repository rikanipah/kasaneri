const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHash } = require('node:crypto');
const { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } = require('node:fs');
const os = require('node:os');
const { join } = require('node:path');
const { ContentAssets, Repository, localContentAsset } = require('../dist/storage-test.cjs');

const CHUNK = 256 * 1024;

function chunkOf(bytes, offset, filename = '样本.bin', mime = 'application/octet-stream') {
  const slice = bytes.subarray(offset, Math.min(offset + CHUNK, bytes.length));
  return { filename, mime, size: bytes.length, offset, data: slice.toString('base64') };
}

test('附件中断后保留半截文件，续传收齐并校验通过', () => {
  const dir = mkdtempSync(join(os.tmpdir(), 'asset-resume-'));
  const db = new Repository(dir);
  try {
    const bytes = Buffer.alloc(300 * 1024, 7);
    const id = createHash('sha256').update(bytes).digest('hex');
    const assets = new ContentAssets(db);

    const first = assets.receive(id, chunkOf(bytes, 0));
    assert.deepEqual(first, { nextOffset: CHUNK, done: false });

    // 断线：保留半截文件与进度
    assets.abort(id);
    const resume = assets.resume(id);
    assert.equal(resume.offset, CHUNK, '续传位置等于已收字节数');

    // 从断点继续
    assets.receive(id, chunkOf(bytes, resume.offset));
    const local = localContentAsset(db, id);
    assert.ok(local, '收齐后能在库里找到附件');
    assert.equal(local.asset.size, bytes.length);
    assert.deepEqual(readFileSync(local.path), bytes);
    assert.equal(assets.resume(id), null, '收齐后没有半截记录');
  } finally {
    db.close();
  }
});

test('半截文件对不上时拒绝续传，不会拼出坏文件', () => {
  const dir = mkdtempSync(join(os.tmpdir(), 'asset-resume-bad-'));
  const db = new Repository(dir);
  try {
    const bytes = Buffer.alloc(300 * 1024, 3);
    const id = createHash('sha256').update(bytes).digest('hex');
    const assets = new ContentAssets(db);
    assets.receive(id, chunkOf(bytes, 0));
    assets.abort(id);

    // 元信息变了（大小不同）→ 续传请求必须被拒绝
    const other = Buffer.alloc(400 * 1024, 3);
    assert.throws(() => assets.receive(id, chunkOf(other, CHUNK)), /附件分片位置或信息发生变化/);
    assert.equal(assets.resume(id), null, '坏掉的半截文件已被清掉');
  } finally {
    db.close();
  }
});

test('续传收齐但文件被改过：SHA-256 校验失败并清理', () => {
  const dir = mkdtempSync(join(os.tmpdir(), 'asset-resume-hash-'));
  const db = new Repository(dir);
  try {
    const bytes = Buffer.alloc(300 * 1024, 5);
    const id = createHash('sha256').update(bytes).digest('hex');
    const assets = new ContentAssets(db);
    assets.receive(id, chunkOf(bytes, 0));
    assets.abort(id);
    const tampered = Buffer.alloc(300 * 1024, 6);
    assert.throws(() => assets.receive(id, chunkOf(tampered, CHUNK)), /SHA-256/);
    assert.equal(assets.resume(id), null);
    assert.equal(localContentAsset(db, id), null);
  } finally {
    db.close();
  }
});

test('分片写满但还没改名就崩溃：续传时直接收尾，不再卡在空分片上', () => {
  const dir = mkdtempSync(join(os.tmpdir(), 'asset-finalize-'));
  const db = new Repository(dir);
  try {
    const bytes = Buffer.alloc(300 * 1024, 9);
    const id = createHash('sha256').update(bytes).digest('hex');
    const assets = new ContentAssets(db);
    assets.receive(id, chunkOf(bytes, 0));
    assets.abort(id);
    // 模拟「writeMeta(offset=size) 之后、renameSync 之前」崩溃：半截文件其实已经写满。
    const partial = join(dir, 'assets', '.sync-' + id + '.partial');
    appendFileSync(partial, bytes.subarray(CHUNK));
    writeFileSync(partial + '.json', JSON.stringify({
      filename: '样本.bin', mime: 'application/octet-stream', size: bytes.length, offset: bytes.length, updatedAt: Date.now(),
    }));
    const restarted = new ContentAssets(db);
    assert.equal(restarted.resume(id), null, '写满的文件在续传时收尾，不再返回 offset=size');
    const local = localContentAsset(db, id);
    assert.ok(local, '收尾后直接登记为正式附件');
    assert.deepEqual(readFileSync(local.path), bytes);
  } finally {
    db.close();
  }
});

test('写满但内容对不上：清掉半截文件，不登记坏附件', () => {
  const dir = mkdtempSync(join(os.tmpdir(), 'asset-finalize-bad-'));
  const db = new Repository(dir);
  try {
    const bytes = Buffer.alloc(300 * 1024, 3);
    const id = createHash('sha256').update(bytes).digest('hex');
    const assets = new ContentAssets(db);
    assets.receive(id, chunkOf(bytes, 0));
    assets.abort(id);
    const partial = join(dir, 'assets', '.sync-' + id + '.partial');
    writeFileSync(partial, Buffer.alloc(bytes.length, 4));
    writeFileSync(partial + '.json', JSON.stringify({
      filename: '样本.bin', mime: 'application/octet-stream', size: bytes.length, offset: bytes.length, updatedAt: Date.now(),
    }));
    const restarted = new ContentAssets(db);
    assert.equal(restarted.resume(id), null);
    assert.equal(localContentAsset(db, id), null, '校验不过的半截文件不能登记');
    assert.equal(restarted.resume(id), null, '半截文件与元信息都已清掉');
  } finally {
    db.close();
  }
});

test('分片字段或编码非法：按原错误文案拒绝，不落半截文件', () => {
  const dir = mkdtempSync(join(os.tmpdir(), 'asset-invalid-'));
  const db = new Repository(dir);
  try {
    const bytes = Buffer.alloc(8, 1);
    const id = createHash('sha256').update(bytes).digest('hex');
    const assets = new ContentAssets(db);
    const base = chunkOf(bytes, 0);
    for (const chunk of [
      { ...base, filename: 'a/b' },
      { ...base, filename: '' },
      { ...base, mime: 'image' },
      { ...base, size: -1 },
      { ...base, offset: 9 },
    ]) {
      assert.throws(() => assets.receive(id, chunk), /收到无效的附件分片/);
    }
    assert.throws(() => assets.receive(id, { ...base, data: 'AQ' }), /附件分片长度或编码不符/);
    assert.throws(() => assets.receive(id, { ...base, size: 9 }), /附件分片长度或编码不符/);
    assert.equal(existsSync(join(dir, 'assets', '.sync-' + id + '.partial')), false);
  } finally {
    db.close();
  }
});

test('接收中途偏移或信息变化：拒绝但不丢当前进度', () => {
  const dir = mkdtempSync(join(os.tmpdir(), 'asset-changed-'));
  const db = new Repository(dir);
  try {
    const bytes = Buffer.alloc(300 * 1024, 2);
    const id = createHash('sha256').update(bytes).digest('hex');
    const assets = new ContentAssets(db);
    assets.receive(id, chunkOf(bytes, 0));
    assert.throws(() => assets.receive(id, chunkOf(bytes, 0)), /附件分片位置或信息发生变化/);
    assert.throws(
      () => assets.receive(id, { ...chunkOf(bytes, CHUNK), mime: 'image/png' }),
      /附件分片位置或信息发生变化/,
    );
    assets.abort(id);
    assert.equal(assets.resume(id).offset, CHUNK);
  } finally {
    db.close();
  }
});

test('续传元信息过期：清理半截文件并从零重来', () => {
  const dir = mkdtempSync(join(os.tmpdir(), 'asset-expired-'));
  const db = new Repository(dir);
  try {
    const bytes = Buffer.alloc(300 * 1024, 4);
    const id = createHash('sha256').update(bytes).digest('hex');
    const assets = new ContentAssets(db);
    assets.receive(id, chunkOf(bytes, 0));
    assets.abort(id);
    const partial = join(dir, 'assets', '.sync-' + id + '.partial');
    writeFileSync(partial + '.json', JSON.stringify({
      filename: '样本.bin', mime: 'application/octet-stream', size: bytes.length, offset: CHUNK, updatedAt: Date.now() - 8 * 24 * 60 * 60 * 1000,
    }));
    assert.equal(new ContentAssets(db).resume(id), null);
    assert.equal(existsSync(partial), false, '过期半截文件已清理');
  } finally {
    db.close();
  }
});

test('读取分块：校验偏移并返回块内容', () => {
  const dir = mkdtempSync(join(os.tmpdir(), 'asset-read-'));
  const db = new Repository(dir);
  try {
    const bytes = Buffer.alloc(10, 8);
    const id = createHash('sha256').update(bytes).digest('hex');
    const assets = new ContentAssets(db);
    assert.deepEqual(assets.receive(id, chunkOf(bytes, 0)), { nextOffset: 10, done: true });
    const chunk = assets.read(id, 0);
    assert.equal(chunk.data, bytes.toString('base64'));
    assert.equal(assets.read(id, 10).data, '');
    assert.throws(() => assets.read(id, 11), /附件读取位置无效/);
    assert.throws(() => assets.read(id, -1), /附件读取位置无效/);
    assert.equal(assets.read(createHash('sha256').update('缺失').digest('hex'), 0), null);
  } finally {
    db.close();
  }
});
