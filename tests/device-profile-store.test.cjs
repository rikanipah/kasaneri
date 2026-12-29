const assert = require('node:assert/strict');
const { test } = require('node:test');
const { buildSync } = require('esbuild');
const {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');

const bundle = buildSync({
  entryPoints: [resolve(__dirname, '../src/app/library-host/device-profile.ts')],
  platform: 'node',
  bundle: true,
  format: 'cjs',
  write: false,
});
const moduleRef = { exports: {} };
new Function('module', 'require', bundle.outputFiles[0].text)(moduleRef, require);
const { deviceProfileStore } = moduleRef.exports;

const integrity = '资料库完整性校验失败。';
const secureSave = '系统无法安全保存同步口令。';

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kn-device-profile-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function mockStorage(available = true) {
  const state = { available, encrypted: [], decrypted: [] };
  return {
    state,
    isEncryptionAvailable: () => state.available,
    encryptString: text => {
      if (!state.available) throw Error('mock unavailable');
      state.encrypted.push(text);
      return Buffer.concat([Buffer.from('mock:'), Buffer.from(text, 'utf8')]);
    },
    decryptString: buffer => {
      if (!state.available) throw Error('mock unavailable');
      const text = buffer.toString('utf8');
      if (!text.startsWith('mock:')) throw Error('mock corrupt');
      const value = text.slice(5);
      state.decrypted.push(value);
      return value;
    },
  };
}

const profileFile = (dir, category) => join(dir, `device-profile-${category}.json`);

function assertFails(action, message, secrets = []) {
  assert.throws(action, error => {
    assert.equal(error.message, message);
    for (const secret of secrets) assert.equal(error.message.includes(secret), false);
    return true;
  });
}

test('按类别独立原子保存并加密口令，文件权限 0600 且不留临时文件', t => {
  const dir = tempDir(t);
  const storage = mockStorage();
  const testStore = deviceProfileStore(dir, 'test', storage);
  const formalStore = deviceProfileStore(dir, 'formal', storage);

  assert.equal(testStore.read(), undefined);
  assert.equal(formalStore.read(), undefined);

  testStore.write({ name: '测试机', port: 38641, passphrase: 'plain-secret-9f3a' });
  formalStore.write({ name: '正式机', port: 38642, passphrase: 'other-secret-4b7c' });

  assert.deepEqual(testStore.read(), { name: '测试机', port: 38641, passphrase: 'plain-secret-9f3a' });
  assert.deepEqual(formalStore.read(), { name: '正式机', port: 38642, passphrase: 'other-secret-4b7c' });
  assert.deepEqual(readdirSync(dir).sort(), ['device-profile-formal.json', 'device-profile-test.json']);

  for (const category of ['test', 'formal']) {
    const file = profileFile(dir, category);
    const text = readFileSync(file, 'utf8');
    assert.equal(text.includes('plain-secret-9f3a'), false);
    assert.equal(text.includes('other-secret-4b7c'), false);
    const parsed = JSON.parse(text);
    assert.equal(parsed.version, 1);
    assert.equal(parsed.passphrase.scheme, 'safeStorage');
    assert.equal(typeof parsed.passphrase.data, 'string');
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  }
  assert.equal(storage.state.encrypted.includes('plain-secret-9f3a'), true);
  assert.equal(storage.state.encrypted.includes('other-secret-4b7c'), true);
});

test('加密不可用时非空口令报错并保留旧内容，空口令仍可保存', t => {
  const dir = tempDir(t);
  const storage = mockStorage(true);
  const store = deviceProfileStore(dir, 'formal', storage);
  const file = profileFile(dir, 'formal');

  store.write({ name: '旧机', port: 38641, passphrase: 'old-secret-1a2b' });
  const before = readFileSync(file);

  storage.state.available = false;
  assertFails(
    () => store.write({ name: '新机', port: 39999, passphrase: 'new-secret-3c4d' }),
    secureSave,
    ['new-secret-3c4d', '新机', '39999'],
  );
  assert.deepEqual(readFileSync(file), before);
  assert.equal(readdirSync(dir).some(name => name.endsWith('.tmp')), false);

  // 空口令不依赖 safeStorage，可覆盖旧内容且不保存明文口令。
  store.write({ name: '空口令机', port: 38643, passphrase: '' });
  assert.deepEqual(store.read(), { name: '空口令机', port: 38643, passphrase: '' });
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(parsed.passphrase, null);
  assert.equal(readFileSync(file, 'utf8').includes('old-secret-1a2b'), false);

  // 首次写入失败时不产生文件或临时文件。
  const fresh = join(dir, 'fresh');
  const freshStore = deviceProfileStore(fresh, 'test', storage);
  assertFails(
    () => freshStore.write({ name: '新机', port: 38644, passphrase: 'fresh-secret-5e6f' }),
    secureSave,
    ['fresh-secret-5e6f'],
  );
  assert.equal(existsSync(profileFile(fresh, 'test')), false);
  assert.equal(freshStore.read(), undefined);

  // 加密函数本身抛错时同样不泄露内容。
  storage.state.available = true;
  const failing = {
    ...storage,
    encryptString: () => {
      throw Error('leaked-secret-detail');
    },
  };
  const failingStore = deviceProfileStore(dir, 'test', failing);
  assertFails(
    () => failingStore.write({ name: '新机', port: 38645, passphrase: 'throw-secret-7a8b' }),
    secureSave,
    ['throw-secret-7a8b', 'leaked-secret-detail'],
  );
  assert.equal(existsSync(profileFile(dir, 'test')), false);
});

test('损坏、明文口令和无法解密的内容都按完整性错误拒绝且不泄露数据', t => {
  const dir = tempDir(t);
  const storage = mockStorage();
  const store = deviceProfileStore(dir, 'test', storage);
  const file = profileFile(dir, 'test');

  store.write({ name: '测试机', port: 38641, passphrase: 'plain-secret-9f3a' });
  const valid = readFileSync(file, 'utf8');

  writeFileSync(file, '{broken', 'utf8');
  assertFails(() => store.read(), integrity, ['broken']);

  writeFileSync(
    file,
    JSON.stringify({ version: 1, name: '测试机', port: 38641, passphrase: 'plain-secret-9f3a' }),
    'utf8',
  );
  assertFails(() => store.read(), integrity, ['plain-secret-9f3a']);

  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      name: '测试机',
      port: 38641,
      passphrase: { scheme: 'safeStorage', data: Buffer.from('bad-cipher').toString('base64') },
    }),
    'utf8',
  );
  assertFails(() => store.read(), integrity, ['bad-cipher']);

  writeFileSync(file, JSON.stringify({ version: 2, name: '测试机', port: 38641, passphrase: null }), 'utf8');
  assertFails(() => store.read(), integrity);

  writeFileSync(file, JSON.stringify({ version: 1, name: '', port: 38641, passphrase: null }), 'utf8');
  assertFails(() => store.read(), integrity);

  // 解密时加密不可用也不能回退成明文或泄露内容。
  writeFileSync(file, valid, 'utf8');
  storage.state.available = false;
  assertFails(() => store.read(), integrity, ['plain-secret-9f3a']);

  // 非法写入不破坏已有内容。
  storage.state.available = true;
  assertFails(() => store.write({ name: '', port: 38641, passphrase: '' }), integrity);
  assert.equal(readFileSync(file, 'utf8'), valid);
});

if (process.platform === 'linux') test('无安全密钥服务时拒绝 basic_text 回退，不落盘口令', t => {
  const dir = tempDir(t);
  const storage = mockStorage();
  storage.getSelectedStorageBackend = () => 'basic_text';
  const store = deviceProfileStore(dir, 'test', storage);
  assertFails(() => store.write({ name: '本机', port: 38643, passphrase: 'test-only' }), secureSave);
  assert.equal(store.read(), undefined);
  assert.deepEqual(storage.state.encrypted, []);
});
