// 依据 md/对齐/09-同步.md 9.5 默认暂停底线：
// 真实 sync-bootstrap 源码在冷启动即使存在新鲜的 force-sync-resume.json，
// startDeferred() 也只加载设置，不得自动恢复同步；同步服务以 globalPauseOnOpen 创建，
// 并按 !app.isPackaged || process.env.READING_DATA_DIR 选择 test/formal 发行类别。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { transformSync } = require('esbuild');

const bootstrapSource = readFileSync(join(__dirname, '../src/app/library-host/sync-bootstrap.ts'), 'utf8');
const { code: bootstrapCode } = transformSync(bootstrapSource, {
  loader: 'ts',
  format: 'cjs',
  target: 'node24',
});

function loadBootstrap({ stateDir, isPackaged, readingDataDir }) {
  const calls = [];
  let serviceDeps;
  const previousReadingDataDir = process.env.READING_DATA_DIR;
  if (readingDataDir === undefined) delete process.env.READING_DATA_DIR;
  else process.env.READING_DATA_DIR = readingDataDir;

  try {
    const modules = {
      'node:fs': require('node:fs'),
      'node:path': require('node:path'),
      electron: { app: { isPackaged, getVersion: () => '1.0.0' } },
      '../../core/build-identity': { parseBuildIdentity: value => value },
      '../../core/i18n': { t: key => key },
      '../../sync/runtime': {
        configureSyncCategory: category => {
          calls.push(['configureSyncCategory', category]);
        },
        createSyncService: deps => {
          serviceDeps = deps;
          calls.push(['createSyncService']);
          return {
            registerIpc() {
              calls.push(['registerIpc']);
            },
            notifyLocalChange() {},
            async loadSettings() {
              calls.push(['loadSettings']);
            },
            async manage(command) {
              calls.push(['manage', command]);
            },
            withPausedLibrary: work => work(),
            suspend: async () => {},
          };
        },
      },
      '../backup-extras': { backupLocations: () => ({}) },
      '../libraries': {
        isLibrarySyncEnabled: () => false,
        readLibraryRegistry: () => ({ activeId: 'default', libraries: [] }),
      },
      './device-profile': { deviceProfileStore: () => ({}) },
      './backup-ipc': {
        registerBackupIpc() {
          calls.push(['registerBackupIpc']);
        },
      },
      './maintenance': {
        startTrashCleanup() {
          calls.push(['startTrashCleanup']);
        },
      },
      './sharing': { createSharingHost: () => ({}) },
    };

    const mod = { exports: {} };
    new Function('require', 'module', 'exports', bootstrapCode)(id => modules[id] ?? {}, mod, mod.exports);

    const ipc = {
      call: async () => undefined,
      protectedCards: () => new Set(),
      setNotifyLocalChange() {},
    };
    const windows = {
      pickDirectory: async () => null,
      isSyncWindow: () => false,
      windowOf: () => null,
      isWorkspaceWindow: () => false,
      isOurWindow: () => false,
    };
    const paths = {
      baseDir: stateDir,
      stateDir,
      getDataDir: () => stateDir,
      getLibraryDir: () => stateDir,
      getTrashDir: () => stateDir,
      getNamedRoot: () => undefined,
    };
    const runtime = {
      isBusy: () => false,
      isDatabaseRunning: () => true,
      waitForDatabase: async () => {
        calls.push(['waitForDatabase']);
      },
      workspaces: () => undefined,
      restoreChannel: {},
      withSnapshot: work => work(),
    };
    const logs = [];

    const handle = mod.exports.prepareSyncAndBackupServices(
      { handle() {}, removeHandler() {} },
      windows,
      ipc,
      paths,
      runtime,
      (label, error) => logs.push([label, error]),
    );

    return { handle, calls, serviceDeps, logs };
  } finally {
    if (previousReadingDataDir === undefined) delete process.env.READING_DATA_DIR;
    else process.env.READING_DATA_DIR = previousReadingDataDir;
  }
}

function withStateDir(t) {
  const stateDir = mkdtempSync(join(tmpdir(), 'kn-sync-bootstrap-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  return stateDir;
}

test('新鲜 force-sync-resume.json 存在时 startDeferred 只加载设置，不自动恢复且不重复启动', async t => {
  const stateDir = withStateDir(t);
  writeFileSync(
    join(stateDir, 'force-sync-resume.json'),
    JSON.stringify({ sharedId: 'shared-1', at: Date.now() }),
    'utf8',
  );

  const { handle, calls, serviceDeps, logs } = loadBootstrap({
    stateDir,
    isPackaged: true,
    readingDataDir: undefined,
  });

  assert.equal(serviceDeps.globalPauseOnOpen, true, '同步服务必须以 globalPauseOnOpen: true 创建');
  assert.equal(
    calls.some(([name]) => name === 'loadSettings' || name === 'waitForDatabase'),
    false,
    'prepare 阶段不得提前加载设置或等待数据库',
  );

  await Promise.all([handle.startDeferred(), handle.startDeferred()]);
  await handle.startDeferred();

  const count = name => calls.filter(([entry]) => entry === name).length;
  assert.equal(count('waitForDatabase'), 1, '多次调用 startDeferred 只能启动一次');
  assert.equal(count('loadSettings'), 1, '多次调用 startDeferred 只能加载一次设置');
  assert.equal(count('startTrashCleanup'), 1, '多次调用 startDeferred 只能注册一次垃圾桶清理');
  assert.equal(
    calls.some(([name, arg]) => name === 'manage' && arg?.action === 'resume'),
    false,
    '冷启动不得根据 force-sync-resume.json 自动 manage resume',
  );
  assert.equal(
    calls.some(([name]) => name === 'manage'),
    false,
    'startDeferred 不得调用 manage',
  );
  assert.deepEqual(logs, [], 'startDeferred 正常完成时不应记录错误');
});

test('同步类别按 !app.isPackaged || process.env.READING_DATA_DIR 选择 test 或 formal', t => {
  const cases = [
    { isPackaged: false, readingDataDir: undefined, expected: 'test' },
    { isPackaged: false, readingDataDir: '/tmp/reading-data', expected: 'test' },
    { isPackaged: true, readingDataDir: '/tmp/reading-data', expected: 'test' },
    { isPackaged: true, readingDataDir: '', expected: 'formal' },
    { isPackaged: true, readingDataDir: undefined, expected: 'formal' },
  ];

  for (const { isPackaged, readingDataDir, expected } of cases) {
    const stateDir = withStateDir(t);
    const { calls } = loadBootstrap({ stateDir, isPackaged, readingDataDir });
    const categories = calls.filter(([name]) => name === 'configureSyncCategory').map(([, value]) => value);
    assert.deepEqual(
      categories,
      [expected],
      `isPackaged=${isPackaged} READING_DATA_DIR=${String(readingDataDir)} 应配置为 ${expected}`,
    );
  }
});
