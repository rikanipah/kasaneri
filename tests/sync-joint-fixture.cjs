/** 组合一次性资料库、真实数据库 Worker 和仅监听回环的桌面同步对端。 */
'use strict';
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { Worker } = require('node:worker_threads');
const net = require('node:net');
const {
  createLibraryEntry,
  createSharingHost,
  createSyncService,
  DatabaseClient,
  prepareLibraryV48,
  Repository,
  readLibraryRegistry,
  resolveLibraryPaths,
  setActiveLibrary,
} = require('../dist/storage-test.cjs');

const baseDir = resolve(__dirname, '../dist');

function localOnly(mock) {
  const listen = net.Server.prototype.listen;
  mock.method(net.Server.prototype, 'listen', function (opts, ...args) {
    if (typeof opts === 'object' && opts !== null && 'port' in opts) opts = { ...opts, host: '127.0.0.1' };
    else assert.equal(args[0], '127.0.0.1');
    return listen.call(this, opts, ...args);
  });
  mock.method(require('node:dgram'), 'createSocket', () => {
    throw Error('隔离验收不启用局域网发现');
  });
}

async function until(read, done, label, timeout = 15000) {
  const end = Date.now() + timeout;
  let value;
  do {
    value = await read();
    if (done(value)) return value;
    await delay(60);
  } while (Date.now() < end);
  assert.fail(label + ': ' + JSON.stringify(value)?.slice(0, 360));
}

async function freePort() {
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(done => probe.close(done));
  return port;
}

function isolatedRoot() {
  const base = fs.realpathSync(tmpdir());
  const dir = fs.realpathSync(fs.mkdtempSync(join(base, 'kn-sync-joint-')));
  assert.equal(dirname(dir), base);
  assert.match(basename(dir), /^kn-sync-joint-[A-Za-z0-9_-]+$/);
  return {
    dir,
    dispose() {
      assert.equal(fs.realpathSync(dir), dir);
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
    },
  };
}

function synthetic(id, kind, title) {
  return {
    id,
    kind,
    title,
    parentId: kind === 'folder' ? null : '10',
    sourceId: null,
    anchor: null,
    position: Number(id),
    content: kind === 'folder' ? '' : '正文 ' + id,
    answer: kind === 'cloze' ? '答案 ' + id : '',
  };
}

async function machine(root, name, password, count, desktopVersion) {
  const home = join(root, name),
    stateDir = join(home, 'state'),
    dataDir = join(home, 'data');
  const collections = join(home, 'collections'),
    port = await freePort();
  fs.mkdirSync(collections, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const registry = () => readLibraryRegistry(stateDir);
  const current = () => {
    const r = registry();
    return r.libraries.find(row => row.id === r.activeId);
  };
  const paths = entry => resolveLibraryPaths(dataDir, entry);
  let picked = 0;
  const sharing = createSharingHost({
    stateDir,
    dataDir,
    baseDir,
    pick: async () => {
      const dir = join(collections, 'accepted-' + ++picked);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    },
    isBusy: () => false,
  });
  const live = new Set(),
    logs = [],
    handlers = new Map();
  let peak = 0,
    worker;
  const hook = {};
  const background = sharing.background;
  const original = background.open;
  background.idleMs = 450;
  background.open = entry => {
    assert.ok(!live.has(entry.id));
    const bg = original(entry),
      close = bg.close.bind(bg);
    const request = bg.request.bind(bg);
    bg.request = async (action, payload) => {
      if (hook.backgroundBefore) await hook.backgroundBefore(action, payload, entry);
      return request(action, payload);
    };
    live.add(entry.id);
    peak = Math.max(peak, live.size);
    bg.close = async () => {
      try {
        await close();
      } finally {
        live.delete(entry.id);
      }
    };
    return bg;
  };
  function connect(entry) {
    return new DatabaseClient(
      new Worker(join(baseDir, 'worker.cjs'), { workerData: { ...paths(entry), contentSync: true } }),
      error => logs.push(String(error)),
    );
  }
  async function prepare(entry, n) {
    const local = paths(entry);
    if (desktopVersion && entry.id === current().id) {
      await prepareLibraryV48(local.libraryDir, join(stateDir, 'upgrade-snapshots'), local.trashDir);
    }
    const db = new Repository(local.libraryDir, local.trashDir);
    try {
      db.setSetting('backupSettings', { enabled: false });
      db.setSetting('seedLibraryV2', true);
      if (n !== undefined)
        db.importData(
          [
            synthetic('10', 'folder', '分组'),
            synthetic('20', 'topic', name + '-正文'),
            ...Array.from({ length: n }, (_, i) => synthetic(String(i + 30), 'cloze', '检测 ' + i)),
          ],
          'fixture',
        );
    } finally {
      db.close();
    }
    const c = connect(entry);
    try {
      await c.ready;
      await c.request('syncSaveSettings', {
        config: { enabled: true, startEnabled: true, port, peers: [] },
        secret: { pass: Buffer.from(password).toString('base64') },
        name,
      });
      if (n !== undefined) {
        await c.request('syncContentList', { after: null });
        for (let i = 0; i < n; i++) await c.request('setStudyEnabled', { id: String(i + 30), enabled: true });
      }
    } finally {
      await c.close();
    }
    return entry;
  }
  await prepare(current(), count);
  const request = (action, payload) => worker.request(action, payload);
  const service = createSyncService({
    stateDir,
    dataDir,
    sharing,
    contentSync: true,
    libraryId: () => current().id,
    libraryRoot: () => current().path,
    isLibrarySyncEnabled: () => current().syncEnabled !== false,
    isMainWindow: value => value === 'main',
    isSyncWindow: value => value === 'manager',
    isEditingElsewhere: () => false,
    isDatabaseRunning: () => !!worker?.available,
    getVersion: () => desktopVersion || 'test',
    requirePriorityScale: Boolean(desktopVersion),
    writeLog: (key, msg) => logs.push(key + ' ' + String(msg)),
    waitForDatabase: async () => worker.ready,
    call: async (action, payload) => {
      if (hook.before) await hook.before(action, payload);
      const value = await request(action, payload);
      if (hook.after) hook.after(action, payload, value);
      return value;
    },
  });
  service.registerIpc({ handle: (key, fn) => handlers.set(key, fn) });
  const invoke = (sender, name, ...args) => handlers.get('sync:' + name)({ sender }, ...args);
  const manager = (name, ...args) => invoke('manager', name, ...args);
  const main = (name, ...args) => invoke('main', name, ...args);
  const status = () => manager('status', { light: true });
  const device = async () => ({ deviceId: (await status()).deviceId, name, addresses: ['127.0.0.1:' + port] });
  async function stop() {
    if (!worker) return;
    try {
      await service.suspend();
    } finally {
      await worker.close();
      worker = undefined;
    }
    assert.equal(live.size, 0);
  }
  async function start(entry) {
    assert.ok(!worker);
    if (entry) setActiveLibrary(stateDir, entry.id);
    if (desktopVersion) {
      const local = paths(current());
      await prepareLibraryV48(local.libraryDir, join(stateDir, 'upgrade-snapshots'), local.trashDir);
    }
    worker = connect(current());
    try {
      await worker.ready;
      await service.loadSettings();
    } catch (error) {
      await stop();
      throw error;
    }
  }
  await start();
  return {
    port,
    stateDir,
    dataDir,
    registry,
    current,
    paths,
    request,
    manager,
    main,
    hook,
    start,
    stop,
    live,
    peak: () => peak,
    device,
    status,
    now: () => main('now'),
    get: () => request('get', { id: '20' }),
    manage: (action, entry) => manager('manage', { action, libraryId: entry?.id }),
    create: (title, n = 0) => prepare(createLibraryEntry(stateDir, dataDir, title, collections).created, n),
    async grant(entry, peer, title) {
      const remote = await peer.device();
      const shares = await manager('shares', { action: 'invite', deviceId: remote.deviceId, sharedId: entry.sharedId });
      const row = shares.find(it => it.sharedId === entry.sharedId && it.deviceId === remote.deviceId);
      assert.equal(row.queued, false);
      await peer.manager('shares', { action: 'accept', inviteId: row.inviteId, name: title });
      const mirror = peer.registry().libraries.find(it => it.sharedId === entry.sharedId);
      assert.ok(mirror);
      return mirror;
    },
  };
}

async function pair(count = 0, desktopVersion) {
  const root = isolatedRoot(),
    password = randomUUID(),
    peers = [];
  async function close() {
    try {
      await Promise.all(peers.map(peer => peer.stop()));
    } finally {
      root.dispose();
    }
    for (const peer of peers) assert.ok(peer.peak() <= 2);
  }
  try {
    const a = await machine(root.dir, 'alpha', password, count, desktopVersion);
    peers.push(a);
    const b = await machine(root.dir, 'beta', password, undefined, desktopVersion);
    peers.push(b);
    await a.manager('devices', { action: 'add', device: await b.device() });
    await b.manager('devices', { action: 'add', device: await a.device() });
    const copy = await a.grant(a.current(), b, 'Mirror');
    await b.stop();
    await b.start(copy);
    const state = await b.now();
    assert.equal(state.status.okPeers, 1, JSON.stringify(state.status.peers));
    assert.equal((await b.get()).title, 'alpha-正文');
    return { root: root.dir, a, b, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function save(peer, content) {
  const node = await peer.get();
  return peer.request('save', { id: node.id, revision: node.revision, content, answer: '' });
}

module.exports = { pair, localOnly, until, save, isolatedRoot };
