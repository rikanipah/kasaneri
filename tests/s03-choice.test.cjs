const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, existsSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { openLibraryV48, exportLibraryPackage, Repository, resolveLibraryPaths } = require('../dist/storage-test.cjs');

test('普通导入五个入口的跳过、采用、取消及切库保护', async t => {
  const root = mkdtempSync(join(tmpdir(), 's03-ipc-')),
    dataDir = join(root, 'data'),
    stateDir = join(root, 'state');
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const src = join(root, 'src'),
    file = join(root, 'example.kn');
  const db = (await openLibraryV48(src, join(root, 'backup'), Date.now())).repository;
  db.setSetting('studySettings', { readingPerDay: 39 });
  db.close();
  await exportLibraryPackage(src, '导入样本', file);
  const code = require('esbuild').buildSync({
    stdin: {
      resolveDir: process.cwd(),
      contents:
        "export {registerMainRequests} from './src/app/main-requests';export {registerLibraryTransferIpc} from './src/app/library-host/transfer-ipc';",
    },
    bundle: true,
    format: 'cjs',
    platform: 'node',
    packages: 'external',
    write: false,
  }).outputFiles[0].text;
  let target = 'one',
    choice = 2,
    switched = false,
    dialogs = 0;
  const compiled = { exports: {} },
    handlers = new Map(),
    calls = [],
    owner = {},
    event = { sender: {} };
  const ipcMain = { handle: (name, fn) => handlers.set(name, fn) };
  const dialog = {
    showOpenDialog: async () => ({ filePaths: [file] }),
    showMessageBox: async (win, opts) => {
      assert.equal(win, owner);
      assert.equal(opts.defaultId, 0);
      assert.equal(opts.cancelId, 2);
      assert.equal(opts.buttons.length, 3);
      if (switched) target += 'x';
      dialogs++;
      return { response: choice };
    },
  };
  new Function('module', 'exports', 'require', code)(compiled, compiled.exports, name =>
    name === 'electron' ? { ipcMain, dialog } : name === 'sharp' ? {} : require(name),
  );
  const windows = { windowOf: () => owner, isWorkspaceWindow: () => true, getMainWindow: () => null };
  const noop = () => {},
    call = async (name, input) => {
      calls.push({ name, input });
      return {};
    };
  compiled.exports.registerMainRequests({
    paths: { libraryDir: () => target },
    windows,
    worker: { call, notifyLocalChange: noop, broadcastMain: noop },
    pickDirectory: async () => src,
  });
  compiled.exports.registerLibraryTransferIpc(ipcMain, {
    stateDir,
    getPaths: () => ({ dataDir, libraryDir: target }),
    windows,
    locks: {},
    services: { call },
    notifyLocalChange: noop,
  });
  const merge = () => handlers.get('reading:libraries-import-merge')(event, file);
  const fresh = () => handlers.get('reading:libraries-import-new')(event, file);
  const anki = name => handlers.get('reading:request')(event, name);
  for (choice of [2, 0, 1]) {
    const added = await fresh();
    if (choice === 2) {
      assert.ok(added.cancelled);
      assert.equal(existsSync(stateDir), false);
    } else {
      const local = new Repository(resolveLibraryPaths(dataDir, added.created).libraryDir);
      try {
        assert.equal(local.getSetting('studySettings').readingPerDay, choice ? 39 : null);
      } finally {
        local.close();
      }
    }
    // 依据 md/对齐/01-数据.md:162：取消并入当前库，旧 IPC 通道明确拦截且不触发 worker 合并。
    await assert.rejects(merge(), /已取消资料库合并与局部传输/);
    for (const action of ['importAnkiBundle', 'importAnkiDirectory', 'importAnkiPackage']) await anki(action);
    assert.deepEqual(
      calls.map(x => x.name),
      choice === 2 ? [] : ['importAnkiExport', 'importAnkiSource', 'importAnkiSource'],
    );
    for (const { input } of calls) assert.equal(input.adoptParameters, choice === 1);
    calls.length = 0;
  }
  assert.equal(dialogs, 12);
  switched = true;
  await assert.rejects(merge(), /已取消资料库合并与局部传输/);
  await assert.rejects(anki('importAnkiPackage'), /切换/);
  assert.equal(calls.length, 0);
});
