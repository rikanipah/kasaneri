const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { buildSync } = require('esbuild');
const { Repository, CardCatalog } = require('../dist/storage-test.cjs');

const scratch = mkdtempSync(join(tmpdir(), 'kn-zip-stream-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));

const bundlePath = join(scratch, 'zip-stream.cjs');
buildSync({
  entryPoints: [join(__dirname, '../src/app/zip-stream.ts')],
  platform: 'node',
  format: 'cjs',
  bundle: true,
  outfile: bundlePath,
});
const { packDirectoryToZipStream, unpackZipToDirectoryStream } = require(bundlePath);

function sha256(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

test('流式 ZIP 打包解包大文件与已压缩媒体并忽略 library/cache', async () => {
  const src = join(scratch, 'src-large');
  const out = join(scratch, 'out-large');
  const zip = join(scratch, 'large.kasaneri');
  mkdirSync(join(src, 'library', 'assets', 'aa'), { recursive: true });
  mkdirSync(join(src, 'library', 'cache'), { recursive: true });

  const textFile = join(src, 'library', 'big.txt');
  const mediaFile = join(src, 'library', 'assets', 'aa', 'sample.png');
  const cacheFile = join(src, 'library', 'cache', 'skip.bin');
  writeFileSync(textFile, 'Kasaneri-Stream-Line-0123456789\n'.repeat(250_000), 'utf8');
  writeFileSync(mediaFile, randomBytes(4 * 1024 * 1024));
  writeFileSync(cacheFile, 'ignored');

  await packDirectoryToZipStream(src, zip);
  await unpackZipToDirectoryStream(zip, out);

  assert.equal(sha256(join(out, 'library', 'big.txt')), sha256(textFile));
  assert.equal(sha256(join(out, 'library', 'assets', 'aa', 'sample.png')), sha256(mediaFile));
  assert.equal(existsSync(join(out, 'library', 'cache', 'skip.bin')), false);
});

test('ZIP64 格式往返：包含 ZIP64 EOCD、Locator 与扩展字段', async () => {
  const src = join(scratch, 'src-z64');
  const out = join(scratch, 'out-z64');
  const zip = join(scratch, 'z64.kasaneri');
  mkdirSync(join(src, 'nested'), { recursive: true });
  writeFileSync(join(src, 'manifest.json'), JSON.stringify({ format: 'library-package', ok: true }));
  writeFileSync(join(src, 'nested', 'data.bin'), randomBytes(512 * 1024));

  await packDirectoryToZipStream(src, zip, { forceZip64: true });
  const raw = readFileSync(zip);
  assert.ok(raw.includes(Buffer.from([0x50, 0x4b, 0x06, 0x06])), '应写入 ZIP64 EOCD');
  assert.ok(raw.includes(Buffer.from([0x50, 0x4b, 0x06, 0x07])), '应写入 ZIP64 Locator');

  await unpackZipToDirectoryStream(zip, out);
  assert.equal(sha256(join(out, 'manifest.json')), sha256(join(src, 'manifest.json')));
  assert.equal(sha256(join(out, 'nested', 'data.bin')), sha256(join(src, 'nested', 'data.bin')));
});

test('大量附件条目流式往返与 CRC 损坏检测', async () => {
  const src = join(scratch, 'src-many');
  const out = join(scratch, 'out-many');
  const zip = join(scratch, 'many.kasaneri');
  mkdirSync(join(src, 'assets'), { recursive: true });
  for (let i = 0; i < 600; i++) {
    writeFileSync(join(src, 'assets', `f-${String(i).padStart(4, '0')}.txt`), `payload-${i}`);
  }

  await packDirectoryToZipStream(src, zip);
  await unpackZipToDirectoryStream(zip, out);
  assert.equal(readFileSync(join(out, 'assets', 'f-0000.txt'), 'utf8'), 'payload-0');
  assert.equal(readFileSync(join(out, 'assets', 'f-0599.txt'), 'utf8'), 'payload-599');

  const broken = join(scratch, 'broken.kasaneri');
  const raw = Buffer.from(readFileSync(zip));
  const localSig = raw.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  raw[localSig + 14] ^= 0xff;
  const cdSig = raw.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  raw[cdSig + 16] ^= 0xff;
  writeFileSync(broken, raw);
  await assert.rejects(() => unpackZipToDirectoryStream(broken, join(scratch, 'out-broken')));
});

test('前台搜索按有界批次刷新 FTS 积压，不同步清空全部未索引队列', () => {
  const db = new Repository(join(scratch, 'fts-bounded-lib'));
  try {
    const folder = {
      id: 'f-fts',
      parentId: null,
      sourceId: null,
      kind: 'folder',
      title: 'FTS',
      content: '',
      answer: '',
      anchor: null,
      position: 0,
    };
    const cards = Array.from({ length: 200 }, (_, i) => ({
      ...folder,
      parentId: folder.id,
      kind: 'material',
      id: `fts-card-${String(i).padStart(4, '0')}`,
      position: i + 1,
      title: `Card ${i}`,
      content: `deferred body token_${i} needle_common`,
      answer: '',
    }));
    db.importData([folder, ...cards], 'fts-bounded');
    db.transaction(() => {
      for (const card of cards) {
        db.query('INSERT OR IGNORE INTO fts_unindexed(node_id) VALUES(?)').run(card.id);
      }
    });
    const before = Number(db.query('SELECT COUNT(*) AS n FROM fts_unindexed').get().n);
    assert.equal(before, 200);

    const catalog = new CardCatalog(db);
    catalog.list({ query: 'needle_common', limit: 20 });
    const afterList = Number(db.query('SELECT COUNT(*) AS n FROM fts_unindexed').get().n);
    assert.equal(afterList, 136);

    catalog.tree({ query: 'needle_common' });
    const afterTree = Number(db.query('SELECT COUNT(*) AS n FROM fts_unindexed').get().n);
    assert.equal(afterTree, 72);
  } finally {
    db.close();
  }
});
