const test = require('node:test');
const assert = require('node:assert/strict');
const { resolve } = require('node:path');

const api = require('esbuild').build({
  stdin: {
    resolveDir: resolve(__dirname, '..'),
    contents: `
      export * from './src/sync/runtime/conflict-summary';
      export { registerSyncIpc } from './src/sync/runtime/ipc-bridge';
      export { countConflictItems } from './src/features/sync/conflict-sections';
    `,
  },
  bundle: true,
  format: 'cjs',
  platform: 'node',
  write: false,
  external: ['sharp', 'electron'],
  loader: { '.md': 'text' },
}).then(({ outputFiles }) => {
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
});

const structure = (nodeId, fields) => ({ kind: 'structure', nodeId, headId: 'h', reason: 'structure', canKeepLocal: true, ...fields });
const memory = [structure('a', { section: 'memory' }), structure('b', { partition: 'memory' })];
const todo = [structure('c', { partition: 'unknown' }), structure('d', { partition: 'todo' })];
const content = { kind: 'content', nodeId: 'a', localVersionId: null, versions: [] };
const schedule = { kind: 'schedule', nodeId: 'a', file: 'a.json', at: 1, peer: 'p', selectable: true };
const items = [...memory, ...todo, content, { ...content }, schedule, { ...schedule }];
const setting = key => ({ key: 'settingChoice:' + key, local: { key }, remote: {}, peer: 'p', detectedAt: 1 });
const deck = id => ({ key: 'deckChoice:' + id, local: { key: 'deckOverrides:' + id }, remote: {}, peer: 'p', detectedAt: 1 });

test('旧记忆分区与新标记合并，未知分区归待办，待处理条目保留原始数量', async () => {
  const { countConflictItems, applyContentConflictCounts } = await api;
  assert.equal(countConflictItems(memory, []).structure, 1);
  assert.equal(countConflictItems(todo, []).structure, 1);
  const status = {};
  applyContentConflictCounts(status, items);
  assert.equal(status.contentConflicts, 1);
  assert.equal(status.structureConflicts, 2);
  assert.equal(status.structurePendingEntries, 4);
});

test('全局设置合为一项，各牌组独立去重，同卡的内容和排程分别计数', async () => {
  const { countConflictItems, loadSettingsConflictCount, summarizeConflictList } = await api;
  const settings = [setting('theme'), setting('language'), deck('a'), deck('a'), deck('b')];
  const database = { isDatabaseRunning: () => true, call: async () => settings };
  assert.deepEqual(countConflictItems(items, settings), { content: 1, schedule: 1, structure: 2, settings: 3 });
  assert.equal(await loadSettingsConflictCount(database), 3);
  assert.equal(await summarizeConflictList(items, database), 7);
});

test('设置读取失败时允许保留上次设置计数，列表仍汇总其余三类', async () => {
  const { loadSettingsConflictCount, summarizeConflictList } = await api;
  const database = { isDatabaseRunning: () => true, call: async () => { throw new Error('设置读取失败'); } };
  assert.equal(await loadSettingsConflictCount(database), undefined);
  assert.equal(await summarizeConflictList(items, database), 4);
});


test('主进程对旧接口保留数组，对新接口返回同一批冲突的摘要和等待计数', async () => {
  const { registerSyncIpc } = await api;
  const handlers = new Map();
  const settings = [setting('a'), setting('b'), deck('x')];
  const syncStatus = { pendingItems: [{ reason: 'structure' }, { reason: 'attachment' }] };
  registerSyncIpc({ handle: (name, handler) => handlers.set(name, handler) }, {
    contentSync: true,
    windows: { isMainWindow: () => true, isSyncWindow: () => true, canHandleConflicts: () => true },
    records: { syncStatus, listScheduleConflicts: async () => [schedule], isChangePushBusy: () => false, failureState: () => ({}) },
    database: {
      isDatabaseRunning: () => true, waitForDatabase: async () => {},
      call: async action => action === 'syncContentConflicts' ? [...memory, ...todo, content] : settings,
    },
    config: { getConfig: () => ({}), getDeviceName: () => 'test', getPassphrase: () => '' },
  });
  const event = { sender: 'test' };
  const list = await handlers.get('sync:conflicts')(event);
  assert.deepEqual(list.counts, { schedule: 1, structure: 2, content: 1 });
  assert.equal(list.count, 6);
  assert.deepEqual(await handlers.get('sync:settings-conflicts')(event), settings);
  assert.deepEqual(await handlers.get('sync:settings-conflicts')(event, true), { items: settings, count: 2 });
  const snapshot = await handlers.get('sync:configuration')(event);
  assert.deepEqual(snapshot.status.pendingCounts, { entries: 4, structure: 1, waiting: 1, listedStructure: 1 });
  assert.equal(snapshot.status.structureConflicts, 2);
});


test('批量计数不读取或序列化卡片版本、结构预览、排程历史及设置值', async () => {
  const { countConflictItems, summarizeConflictList, applyContentConflictCounts } = await api;
  const large = { toJSON() { throw Error('计数不应传输详情'); } };
  const rows = [{ ...content, versions: [large] }, { ...schedule, detail: large }, structure('s', { preview: large })];
  const settings = [{ ...setting('a'), local: { key: 'a', value: large }, remote: large }];
  const status = {};
  applyContentConflictCounts(status, rows);
  assert.deepEqual(status, { contentConflicts: 1, structureConflicts: 1, structurePendingEntries: 1 });
  assert.deepEqual(countConflictItems(rows, settings), { content: 1, structure: 1, schedule: 1, settings: 1 });
  assert.equal(await summarizeConflictList(rows, { isDatabaseRunning: () => true, call: async () => settings }), 4);
});
