/** 备份按稳定身份隔离；跨库回调、无归属快照与恢复闭环。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync, cpSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { basename, dirname, join } = require('node:path');
const { createBackupService, Repository, writeSnapshot, restoreSnapshot } = require('../dist/storage-test.cjs');

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'kn-retention-'));
  const folder = join(root, 'shared');
  const records = new Map();
  const ids = ['a', 'b'].map(id => ({ id, sharedId: randomUUID() }));
  const opts = {
    selected: ids[0],
    read: async () => records.get(opts.selected.id) ?? null,
    choose: async () => folder,
    write: async destination => {
      const path = join(destination, 'Kasaneri-快照-' + new Date(++counter).toISOString().replace(/[:.]/g, '-'));
      mkdirSync(path);
      writeFileSync(join(path, 'manifest.json'), JSON.stringify({ app: 'kasaneri' }));
      return path;
    },
  };
  let counter = Date.now();
  const actions = new Map();
  const service = createBackupService({
    dataDir: root, libraryIdentity: () => opts.selected,
    isOurWindow: () => true, chooseFolder: () => opts.choose(), exportSnapshot: target => opts.write(target),
    call: async (type, payload) => {
      assert.equal(payload.key, 'backupSettings');
      if (type === 'settingGet') return opts.read();
      assert.equal(type, 'settingSet');
      if (opts.rejectSave) throw Error('save failed');
      records.set(opts.selected.id, { ...payload.value });
    }
  });
  service.registerIpc({ handle: (name, action) => actions.set(name, action) });
  const call = (name, payload) => actions.get('backup:' + name)({ sender: {} }, payload);
  const load = async (index, keepLast) => {
    opts.selected = ids[index];
    await service.loadSettings();
    if (keepLast !== undefined) await call('configure', { folder, intervalHours: 17, enabled: false, keepLast });
  };
  const backup = async () => {
    const { result } = await call('now');
    assert.equal(result.ok, true, result.error);
    return result;
  };
  t.after(async () => { await service.stop(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  return { root, folder, opts, records, ids, service, load, call, backup };
}

test('同一备份父目录：两库轮流保留各自的快照，切回后均可独立恢复', async t => {
  const f = fixture(t);
  const paths = f.ids.map(item => join(f.root, item.id, 'library'));
  const cards = paths.map((path, i) => {
    const repo = new Repository(path);
    try {
      const card = repo.create({ kind: 'topic', parentId: repo.ensureDefaultFolder(), title: '库' + i }).node;
      mkdirSync(join(path, 'assets'), {recursive: true});
      writeFileSync(join(path, 'assets', 'fixture.txt'), '附件' + i);
      return card.id;
    } finally { repo.close(); }
  });
  f.opts.write = path => writeSnapshot(paths[f.ids.indexOf(f.opts.selected)], path);
  await f.load(0, 1);
  const [a1, duplicate] = await Promise.all([f.backup(), f.backup()]);
  assert.equal(duplicate.path, a1.path);
  assert.equal(a1.pruned, 0);
  const saved = f.call('status');
  assert.ok(saved.config.lastAt);
  await f.load(1);
  const fresh = f.call('status');
  assert.equal(fresh.config.folder, join(f.root, 'backups'));
  assert.deepEqual([fresh.config.enabled, fresh.config.intervalHours, fresh.config.lastAt, fresh.config.keepDays],
    [true, 24, 0, 7]);
  assert.deepEqual(fresh.status, { at: 0, error: '', path: '' });
  await f.load(1, 2);
  const b1 = await f.backup();
  assert.notEqual(dirname(a1.path), dirname(b1.path));
  assert.ok(existsSync(a1.path));
  await f.load(0);
  assert.deepEqual(f.call('status').config, saved.config);
  const a2 = await f.backup();
  assert.equal(a2.pruned, 1);
  assert.ok(!existsSync(a1.path));
  assert.ok(existsSync(b1.path));
  await f.load(1);
  const b2 = await f.backup();
  assert.equal(b2.pruned, 0);
  const b3 = await f.backup();
  assert.equal(b3.pruned, 1);
  assert.ok(!existsSync(b1.path));
  assert.ok(existsSync(b2.path));
  for (const [i, snap] of [a2, b3].entries()) {
    const target = join(f.root, 'restore-' + i, 'library');
    mkdirSync(target, { recursive: true });
    await restoreSnapshot(snap.path, target, async () => {});
    const restored = new Repository(target);
    try {
      assert.equal(restored.getNode(cards[i]).title, '库' + i);
      assert.equal(readFileSync(join(target, 'assets', 'fixture.txt'), 'utf8'), '附件' + i);
    } finally { restored.close(); }
  }
});

test('旧版、手动、缺清单和从其他库复制过来的快照既不清理也不挤占保留份数', async t => {
  const f = fixture(t);
  await f.load(0, 1);
  const first = await f.backup();
  const root = dirname(first.path);
  const legacy = join(f.folder, 'Kasaneri-快照-2001-01-01T01-01-01-001Z');
  const manual = join(root, 'Kasaneri-快照-2099-01-01T11-11-11-111Z');
  for (const path of [legacy, manual]) {
    mkdirSync(path);
    writeFileSync(join(path, 'manifest.json'), '{}');
  }
  await f.load(1, 1);
  const foreign = await f.backup();
  const copied = join(root, basename(foreign.path));
  cpSync(foreign.path, copied, { recursive: true });
  await f.load(0);
  const current = await f.backup();
  assert.equal(current.pruned, 1);
  assert.ok(!existsSync(first.path));
  rmSync(join(current.path, 'manifest.json'));
  const newest = await f.backup();
  assert.equal(newest.pruned, 0);
  assert.ok([legacy, manual, copied, current.path, foreign.path, newest.path].every(path => existsSync(path)));
});

test('本机登记与共享标识分别参与隔离，改名不丢原有归属，保留 0 份表示永不清理', async t => {
  const f = fixture(t);
  await f.load(0, 0);
  const first = await f.backup();
  const second = await f.backup();
  assert.equal(second.pruned, 0);
  f.ids[1].sharedId = f.ids[0].sharedId;
  await f.load(1, 1);
  const other = await f.backup();
  assert.notEqual(dirname(first.path), dirname(other.path));
  const original = f.ids[0];
  f.ids[0] = { ...original, sharedId: randomUUID() };
  await f.load(0, 1);
  const replacement = await f.backup();
  assert.notEqual(dirname(first.path), dirname(replacement.path));
  f.ids[0] = { ...original, name: 'Renamed' };
  await f.load(0, 1);
  const latest = await f.backup();
  assert.equal(dirname(first.path), dirname(latest.path));
  assert.equal(latest.pruned, 2);
  assert.ok(existsSync(other.path) && existsSync(replacement.path));
});

test('选择目录与设置读取跨越 A → B → A，迟到的旧回调不写入新会话', async t => {
  const f = fixture(t);
  await f.load(0, 2);
  const chosen = Promise.withResolvers();
  f.opts.choose = () => chosen.promise;
  const stale = f.call('choose');
  const read = Promise.withResolvers();
  const initialRead = f.opts.read;
  f.opts.read = () => read.promise;
  const slow = f.load(1);
  f.opts.read = initialRead;
  await f.load(0);
  chosen.resolve(join(f.root, 'other'));
  await assert.rejects(stale);
  read.resolve({ enabled: true, keepLast: 4, folder: join(f.root, 'stale'), lastAt: 5 });
  await slow;
  assert.equal(f.call('status').config.folder, f.folder);
  assert.equal(f.call('status').config.keepLast, 2);
  assert.equal(f.records.get('a').folder, f.folder);
  assert.equal(f.records.has('b'), false);
});

test('备份完成前切换同路径库，旧回调不更新新库状态也不触发过期清理', async t => {
  const f = fixture(t);
  await f.load(0, 1);
  const first = await f.backup();
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const write = f.opts.write;
  f.opts.write = async folder => { started.resolve(); await release.promise; return write(folder); };
  const old = f.call('now');
  await started.promise;
  const pending = f.service.stop();
  await f.load(1, 1);
  f.opts.write = write;
  const own = await f.backup();
  const state = structuredClone(f.call('status'));
  release.resolve();
  await assert.rejects(old);
  await pending;
  assert.deepEqual(f.call('status'), state);
  assert.ok(existsSync(first.path) && existsSync(own.path));
  assert.equal(f.records.get('b').lastAt, state.config.lastAt);
});

test('导出失败、时钟回拨和清单缺失不会清理上一份可用备份', async t => {
  const f = fixture(t);
  await f.load(0, 1);
  const first = await f.backup();
  const at = f.call('status').config.lastAt;
  f.opts.write = async () => { throw Error('disk busy'); };
  assert.equal((await f.call('now')).result.ok, false);
  assert.equal(f.call('status').config.lastAt, at);
  f.opts.write = async folder => {
    const path = join(folder, 'Kasaneri-快照-2000-01-01T01-01-01-001Z');
    mkdirSync(path);
    writeFileSync(join(path, 'manifest.json'), '{}');
    return path;
  };
  const earlier = await f.backup();
  assert.equal(earlier.pruned, 0);
  f.opts.write = async folder => {
    const path = join(folder, 'Kasaneri-快照-2099-01-01T01-01-01-001Z');
    mkdirSync(path);
    return path;
  };
  assert.equal((await f.call('now')).result.ok, false);
  assert.ok(existsSync(first.path) && existsSync(earlier.path));
  assert.equal(readdirSync(dirname(first.path)).length, 3);
});

test('读取设置失败时不按默认值清理或覆盖原策略，显式选定目录后才允许备份', async t => {
  const f = fixture(t);
  await f.load(0, 1);
  const first = await f.backup();
  const original = structuredClone(f.records.get('a'));
  f.opts.read = async () => { throw Error('settings unavailable'); };
  await f.load(0);
  const state = f.call('status');
  assert.equal(state.status.error, 'settings unavailable');
  assert.equal(state.config.enabled, false);
  assert.equal(state.config.folder, '');
  assert.equal((await f.call('now')).result.ok, false);
  assert.deepEqual(f.records.get('a'), original);
  assert.ok(existsSync(first.path));
  await f.call('configure', { enabled: false, folder: f.folder, keepLast: 1 });
  assert.equal((await f.backup()).pruned, 1);
});

function atTime(f, start) {
  let time = Date.parse(start);
  f.opts.write = async destination => {
    const stamp = new Date(time).toISOString().replace(/[:.]/g, '-');
    const path = join(destination, 'Kasaneri-快照-' + stamp + '-' + randomUUID().slice(0, 8));
    mkdirSync(path);
    writeFileSync(join(path, 'manifest.json'), '{}');
    return path;
  };
  return async elapsed => {
    time = Date.parse(start) + elapsed;
    return f.backup();
  };
}

test('整库备份跨午夜且超过十四份时保留整七天，满期才清理', async t => {
  const f = fixture(t);
  await f.load(0);
  const take = atTime(f, '2026-12-31T23:59:59.000+08:00');
  const first = await take(0);
  for (let i = 1; i <= 16; i++) assert.equal((await take(i * 1000)).pruned, 0);
  await f.load(0);
  assert.equal(f.call('status').config.keepDays, 7);
  assert.equal((await take(7 * 86400000 - 1)).pruned, 0);
  assert.ok(existsSync(first.path));
  assert.equal((await take(7 * 86400000)).pruned, 1);
  assert.ok(!existsSync(first.path));
});

test('旧份数保留到显式改天数，重开后按完整二十四小时执行', async t => {
  const f = fixture(t);
  await f.load(0, 3);
  await f.load(0);
  await f.call('configure', { enabled: false, intervalHours: 5 });
  assert.equal(f.call('status').config.keepLast, 3);
  assert.equal(f.call('status').config.keepDays, undefined);
  const take = atTime(f, '2024-02-29T23:59:59Z');
  const first = await take(0);
  await f.call('configure', { enabled: false, keepDays: 1 });
  await f.load(0);
  assert.equal(f.call('status').config.keepDays, 1);
  assert.equal((await take(86400000 - 1)).pruned, 0);
  assert.equal((await take(86400000)).pruned, 1);
  assert.ok(!existsSync(first.path));
});

test('旧版不清理、零天、时钟回拨及非法输入不会误删', async t => {
  const f = fixture(t);
  await f.load(0, 0);
  await f.load(0);
  const take = atTime(f, '2026-01-01T12:00:00Z');
  const first = await take(0);
  assert.equal((await take(10 * 86400000)).pruned, 0);
  await f.call('configure', { enabled: false, keepDays: 0 });
  assert.equal((await take(20 * 86400000)).pruned, 0);
  for (const keepDays of [1.1, -1, 3651, '1', null]) {
    await assert.rejects(f.call('configure', { keepDays }));
    assert.equal(f.call('status').config.keepDays, 0);
  }
  await f.call('configure', { enabled: false, keepDays: 1 });
  assert.equal((await take(15 * 86400000)).pruned, 0);
  assert.ok(existsSync(first.path));
});

test('缩短期限写入失败后仍沿用原保留设置', async t => {
  const f = fixture(t);
  await f.load(0);
  const take = atTime(f, '2026-02-01T00:00:00Z');
  const first = await take(0);
  f.opts.rejectSave = true;
  await assert.rejects(f.call('configure', { keepDays: 1 }), /save failed/);
  f.opts.rejectSave = false;
  assert.equal(f.call('status').config.keepDays, 7);
  assert.equal((await take(2 * 86400000)).pruned, 0);
  assert.ok(existsSync(first.path));
});
