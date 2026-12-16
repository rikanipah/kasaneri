const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, existsSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { EventEmitter } = require('node:events');
const { Worker } = require('node:worker_threads');
const {
  DatabaseClient,
  Repository,
  createLibraryEntry,
  setActiveLibrary,
  resolveLibraryPaths,
  openLibraryV48,
  StudyService,
  extractLibraryPackage,
} = require('../dist/storage-test.cjs');

test('S03 整库及选卡导出勾选框，实际打包、跨库写入与取消保护', async t => {
  const root = mkdtempSync(join(tmpdir(), 's03-export-ipc-')),
    stateDir = join(root, 'state'),
    dataDir = join(root, 'data');
  let client;
  t.after(async () => {
    await client?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const create = async (name, limit) => {
    const { created } = createLibraryEntry(stateDir, dataDir, name);
    const { libraryDir } = resolveLibraryPaths(dataDir, created);
    const { repository: db } = await openLibraryV48(libraryDir, join(root, 'backup'), Date.now());
    try {
      db.setSetting('studySettings', { readingPerDay: limit, readingInitialDays: 8 });
      const study = await StudyService.create(db);
      const parentId = db.create({ kind: 'folder', title: '目录' }).node.id;
      const id = db.create({ kind: 'topic', parentId, title: name, content: '正文' }).node.id;
      study.register(id);
      db.setSetting('todoOrigin:' + id, { read: 7, later: 3, sort: 2, paused: false });
      if (name === 'Source') {
        const childId = db.create({ kind: 'material', parentId: id, title: '摘录', content: '摘录内容' }).node.id;
        study.register(childId);
        db.setSetting('readingPendingGrade:' + id, { childId, triggeredAt: 123 });
      }
      return { created, libraryDir, id };
    } finally {
      db.close();
    }
  };
  const source = await create('Source', 37);
  setActiveLibrary(stateDir, source.created.id);
  const { libraryDir, id } = source;
  client = new DatabaseClient(
    new Worker(resolve(__dirname, '../dist/worker.cjs'), {
      workerData: { libraryDir, expectedSchema: 48, locale: 'zh-CN' },
    }),
    () => {},
  );
  await client.ready;
  let choice = null,
    switched = false,
    dialogCount = 0,
    calls = 0;
  const owner = {},
    sender = new EventEmitter(),
    handlers = new Map(),
    ipc = { handle: (k, fn) => handlers.set(k, fn) };
  const dialog = {
    showMessageBox: async (win, opts) => {
      dialogCount++;
      assert.equal(win, owner);
      assert.equal(opts.checkboxChecked, false);
      assert.match(opts.checkboxLabel, /FSRS/);
      assert.equal(opts.cancelId, 1);
      return { response: choice === null ? 1 : 0, checkboxChecked: choice === true };
    },
  };
  const code = require('esbuild').buildSync({
    entryPoints: [resolve('src/app/library-host/transfer-ipc.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    write: false,
  }).outputFiles[0].text;
  const compiled = { exports: {} };
  new Function('module', 'exports', 'require', code)(compiled, compiled.exports, name =>
    name === 'electron' ? { dialog } : name === 'sharp' ? {} : require(name),
  );
  compiled.exports.registerLibraryTransferIpc(ipc, {
    stateDir,
    getPaths: () => ({ dataDir, libraryDir: switched ? 'other' : libraryDir }),
    windows: { windowOf: () => owner, isWorkspaceWindow: () => true },
    locks: { snapshot: fn => fn(), target: (_, fn) => fn() },
    services: {
      call: (...args) => {
        calls++;
        return client.request(...args);
      },
      prepareCardMove: assert.fail,
    },
    notifyLocalChange: () => {},
  });
  const invoke = (suffix, payload) => handlers.get('reading:libraries-export' + suffix)({ sender }, payload);
  for (const selected of [false, true]) {
    for (choice of [null, false, true]) {
      const path = join(root, 'out-' + selected + '-' + choice + '.kasaneri');
      const target = await create('Target' + selected + choice, 9);
      const options = { ids: [id], mode: 'keep', targetPath: path, targetLibraryId: target.created.id };
      const prior = calls;
      const file = selected ? await invoke('-cards', { ...options, target: 'file' }) : await invoke('', path);
      const direct = selected
        ? await invoke('-cards', { ...options, target: 'library' })
        : await invoke('-to-library', target.created.id);
      if (choice === null) {
        assert.ok(file.cancelled && direct.cancelled);
        assert.equal(calls, prior);
        assert.equal(existsSync(path), false);
        continue;
      }
      assert.ok(file.ok && direct.ok);
      const pkg = await extractLibraryPackage(path);
      try {
        for (const dir of [pkg.libraryDir, target.libraryDir]) {
          const db = new Repository(dir);
          try {
            assert.equal(
              db.getSetting('studySettings')?.readingPerDay,
              choice ? 37 : dir === pkg.libraryDir ? undefined : 9,
            );
            const card = db.query("select id,parent_id from nodes where title='Source'").get();
            assert.equal(
              db.getSetting('readingPendingGrade:' + card.id).childId,
              db.query("SELECT id FROM nodes WHERE parent_id=? AND title='摘录'").get(card.id).id,
            );
            assert.deepEqual(db.getSetting('todoOrigin:' + card.id), { read: 7, later: 3, sort: 2, paused: false });
          } finally {
            db.close();
          }
        }
      } finally {
        await pkg.cleanup();
      }
    }
  }
  choice = null;
  const path = join(root, 'cancel.kasaneri');
  assert.ok((await invoke('-cards', { mode: 'move', ids: [id], target: 'file', targetPath: path })).cancelled);
  assert.equal(sender.listenerCount('did-start-loading'), 0);
  assert.equal(dialogCount, 13);
  choice = true;
  switched = true;
  await assert.rejects(invoke('', path), /切换/);
  assert.equal(existsSync(path), false);
});
