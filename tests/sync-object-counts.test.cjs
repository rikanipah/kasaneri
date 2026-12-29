/** 第 9.6 节运行时冲突计数：内容/排程按卡、结构按分区、设置按全局与各牌组，四类独立不互相去重。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const root = resolve(__dirname, '..');
const api = require('esbuild')
  .build({
    stdin: {
      resolveDir: root,
      contents: [
        "export * from './src/core/sync-conflict-counts';",
        "export { registerSyncIpc } from './src/sync/runtime/ipc-bridge';",
        "export { countConflicts, syncRow } from './src/sync/runtime/worker-pool';",
        "export { createConflictFiles } from './src/sync/conflicts/conflict-files';",
      ].join('\n'),
    },
    bundle: true,
    format: 'cjs',
    platform: 'node',
    write: false,
    external: ['sharp', 'electron'],
    loader: { '.md': 'text' },
  })
  .then(({ outputFiles }) => {
    const mod = { exports: {} };
    new Function('module', 'exports', 'require', outputFiles[0].text)(mod, mod.exports, require);
    return mod.exports;
  });

const content = nodeId => ({ kind: 'content', nodeId, localVersionId: null, versions: [] });
const structure = (nodeId, extra = {}) => ({ kind: 'structure', nodeId, headId: 'h', reason: 'structure', canKeepLocal: true, ...extra });
const schedule = nodeId => ({ kind: 'schedule', nodeId, file: nodeId + '.json', at: 1, peer: 'p', selectable: true });
const setting = key => ({ key: 'settingChoice:' + key, local: { key }, remote: {}, peer: 'p', detectedAt: 1 });
const deck = id => ({ key: 'deckChoice:' + id, local: { key: 'deckOverrides:' + id }, remote: {}, peer: 'p', detectedAt: 1 });

test('四类按裁决对象计数且互不去重', async () => {
  const m = await api;
  const items = [
    schedule('card-a'), schedule('card-a'), schedule('card-b'),
    content('card-a'), content('card-c'),
    structure('folder-a'), structure('folder-b'), structure('card-a'),
  ];
  assert.equal(m.countScheduleConflicts(items), 2);
  assert.equal(m.countContentConflicts(items), 2);
  assert.equal(m.countStructureConflicts(items), 1);
  // 同一张卡的内容与排程冲突分别计入，不合并。
  assert.equal(m.countConflictObjects({
    schedule: m.countScheduleConflicts(items),
    content: m.countContentConflicts(items),
    structure: m.countStructureConflicts(items),
    settings: 0,
  }), 5);
});

test('结构冲突按分区归并，最多三个分区', async () => {
  const m = await api;
  const entries = [structure('a'), structure('b'), structure('c'), structure('d')];
  assert.equal(m.countStructureConflicts(entries), 1);
  assert.equal(m.countStructureConflicts([]), 0);
  const parted = [
    structure('a', { partition: 'todo' }),
    structure('b', { partition: 'todo' }),
    structure('c', { partition: 'system' }),
    structure('d', { partition: 'memory' }),
    structure('e', { partition: 'memory' }),
  ];
  assert.equal(m.countStructureConflicts(parted), 3);
});

test('设置冲突：全局整套计一个对象，各牌组各计一个对象，同对象多分支不重复计', async () => {
  const m = await api;
  const items = [
    setting('newCardsPerDay'), setting('newCardsPerDay'), setting('reviewLimit'),
    deck('deck-1'), deck('deck-1'), deck('deck-2'),
  ];
  assert.equal(m.countSettingsConflicts(items), 3);
  assert.equal(m.countSettingsConflicts([setting('a'), setting('b')]), 1);
  assert.equal(m.countSettingsConflicts([]), 0);
  // 缺少键的旧条目无法归并，逐条计入，保持既有调用方行为。
  assert.equal(m.countSettingsConflicts([{}, {}, {}]), 3);
});

test('运行时结构条目数折算为分区数，并兼容按 pendingItems 推断', async () => {
  const m = await api;
  assert.equal(m.structureConflictCount(4), 1);
  assert.equal(m.structureConflictCount(0), 0);
  assert.equal(m.structureConflictCount(undefined, [{ reason: 'structure' }, { reason: 'children' }]), 1);
  assert.equal(m.structureConflictCount(undefined, [{ reason: 'attachment' }]), 0);
  assert.equal(m.structureConflictCount(undefined, undefined), 0);
  assert.equal(m.structurePendingEntries(204, undefined), 204);
  assert.equal(m.structurePendingEntries(undefined, [{ reason: 'structure' }, { reason: 'parent' }]), 1);
  // 入站折算后的状态直接相加，不再次折算。
  assert.equal(m.countConflicts({ conflicts: 1, contentConflicts: 2, settingsConflicts: 3, structureConflicts: 1 }), 7);
  assert.equal(m.countConflicts({ conflicts: 1, contentConflicts: 2, settingsConflicts: 3, structureConflicts: 0 }), 6);
  assert.equal(m.countConflicts({ conflicts: 1, contentConflicts: 2, settingsConflicts: 3, pendingItems: [{ reason: 'restore' }] }), 7);
  const row = m.syncRow(
    { id: 'lib', sharedId: 'share', syncEnabled: true },
    {
      config: { enabled: true },
      failureEvents: [],
      status: { conflicts: 2, contentConflicts: 1, settingsConflicts: 2, structureConflicts: 1, pendingItems: [] },
    },
  );
  assert.equal(row.conflicts, 6);
});

test('排程冲突文件按卡计数：同一卡多份记录只计一次', async t => {
  const { createConflictFiles } = await api;
  const dataDir = fs.mkdtempSync(join(tmpdir(), 'object-counts-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 }));
  const counts = [];
  const file = n => '2026-01-01T00-00-00-000Z_' + String(n).repeat(20);
  const logs = [];
  const files = createConflictFiles({
    dataDir,
    writeLog: (scope, detail) => logs.push(String(detail)),
    onConflictCount: n => counts.push(n),
    async call(action, payload) {
      if (action === 'syncConflictRecords') {
        return [
          { file: file(1), detail: { nodeId: 'card-1' }, at: 1, peer: 'p', archived: false },
          { file: file(2), detail: { nodeId: 'card-1' }, at: 2, peer: 'p', archived: false },
          { file: file(3), detail: { nodeId: 'card-2' }, at: 3, peer: 'p', archived: false },
        ];
      }
      if (action === 'syncConflictResolutions') {
        return Object.fromEntries(payload.items.map(({ file }) => [file, { resolution: null, dispute: null }]));
      }
      if (action === 'syncConflictObsolete') return false;
      throw Error(action);
    },
  });
  assert.equal(await files.refreshScheduleCount(), true, logs.join('|'));
  assert.deepEqual(counts, [2]);
});

test('面板汇总接口一次返回四类对象数与总数', async () => {
  const m = await api;
  const summary = m.summarizeConflicts(
    [schedule('card-a'), schedule('card-a'), content('card-a'), structure('x'), structure('y')],
    [setting('a'), setting('b'), deck('d1'), deck('d1'), deck('d2')],
  );
  assert.deepEqual(summary, { content: 1, structure: 1, schedule: 1, settings: 3, total: 6 });
  assert.deepEqual(m.summarizeConflicts([]), { content: 0, structure: 0, schedule: 0, settings: 0, total: 0 });
});

function ipcFixture(m, overrides = {}) {
  const handlers = new Map();
  const status = {
    conflicts: 0,
    contentConflicts: 0,
    settingsConflicts: 0,
    structureConflicts: 0,
    pendingItems: [],
    peerVersions: {},
    peerBuilds: {},
  };
  const calls = [];
  const scheduleItems = [schedule('card-a'), schedule('card-a'), schedule('card-b')];
  const contentItems = [content('card-a'), content('card-d'), structure('card-a'), structure('folder-b')];
  const settingsItems = [setting('a'), setting('a'), setting('b'), deck('deck-1'), deck('deck-2')];
  const ctx = {
    contentSync: true,
    config: {
      getConfig: () => ({ enabled: true, startEnabled: true, port: 38641, peers: [] }),
      getPassphrase: () => '',
      getDeviceName: () => 'dev',
      setConfig: () => {},
      setPassphrase: () => {},
      setDeviceName: () => {},
      isServerListening: () => true,
    },
    database: {
      isDatabaseRunning: () => true,
      isLibrarySyncEnabled: () => true,
      waitForDatabase: async () => {},
      call: async action => {
        calls.push(action);
        if (action === 'syncContentConflicts') return contentItems;
        if (action === 'syncSettingsConflicts') return settingsItems;
        if (action === 'syncSettingsResolve') return { key: 'a', value: 1 };
        throw Error(action);
      },
    },
    windows: {
      canHandleConflicts: sender => sender === 'trusted',
      isMainWindow: sender => sender === 'trusted',
      isSyncWindow: sender => sender === 'trusted',
      isEditingElsewhere: () => false,
    },
    lifecycle: {
      abortAndWaitCycle: async () => {},
      startSyncServer: async () => {},
      syncDiscoveryLifecycle: () => {},
      scheduleSync: () => {},
      runSyncCycle: async () => {},
      nudgePeersToPull: async () => {},
      clearPeerBackoff: () => {},
      refreshPendingCounts: async () => {},
    },
    records: {
      conflictsDir: tmpdir(),
      syncDeviceId: 'dev',
      syncStatus: status,
      listScheduleConflicts: async () => scheduleItems.map(item => ({ ...item })),
      readScheduleConflict: async () => ({}),
      archiveConflict: async () => {},
      readContentHistory: () => [],
      appendContentHistory: async () => {},
      failureState: () => ({ total: 0, counts: {}, recent: [] }),
      isChangePushBusy: () => false,
    },
    ...overrides,
  };
  m.registerSyncIpc({ handle: (name, fn) => handlers.set(name, fn) }, ctx);
  return { handlers, status, calls, ctx };
}

test('sync:conflicts 返回四类对象总数：排程按卡、内容按卡、结构按分区、设置按全局与牌组', async () => {
  const m = await api;
  const { handlers, status } = ipcFixture(m);
  const result = await handlers.get('sync:conflicts')({ sender: 'trusted' });
  // 排程 card-a、card-b = 2；内容 card-a、card-d = 2；结构仅待办分区 = 1；设置全局 1 + 牌组 2 = 3。
  assert.equal(result.count, 8);
  assert.equal(result.items.length, 7);
  assert.equal(status.contentConflicts, 2);
  assert.equal(status.structureConflicts, 1);
});

test('状态快照与设置裁决后计数按对象折算', async () => {
  const m = await api;
  const { handlers, status } = ipcFixture(m);
  status.conflicts = 2;
  status.contentConflicts = 2;
  status.settingsConflicts = 99;
  status.structureConflicts = 1;
  status.structurePendingEntries = 4;
  status.pendingItems = [{ nodeId: 'a', reason: 'structure', ids: [], title: 't' }];
  const snapshot = await handlers.get('sync:configuration')({ sender: 'trusted' });
  assert.equal(snapshot.status.structureConflicts, 1);
  assert.equal(snapshot.status.structurePendingEntries, 4);
  assert.equal(snapshot.status.settingsConflicts, 3);
  assert.equal(snapshot.settingsConflicts, 3);

  status.settingsConflicts = 0;
  await handlers.get('sync:resolve-settings-conflict')({ sender: 'trusted' }, 'a', 'local');
  assert.equal(status.settingsConflicts, 3);
});
