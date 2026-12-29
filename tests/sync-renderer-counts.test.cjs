const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { setImmediate: nextTurn } = require('node:timers/promises');

function element(tag) {
  return {
    tag, children: [], style: {}, dataset: {}, classList: { add() {}, remove() {} },
    setAttribute() {}, cloneNode() { return element(tag); },
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    get all() { return [this, ...this.children.flatMap(child => child.all ?? [])]; },
  };
}

// 仅在内存中加载真实渲染模块，记录被界面捕获的原生调用失败。
const source = require('esbuild').buildSync({
  stdin: { resolveDir: path.resolve(__dirname, '..'), contents: `
    export {syncIndicatorState, syncConflictCount} from './src/ui/preferences/sync-indicator';
    export {createConflictManager} from './src/features/sync/conflict-manager';
    export {setLocale} from './src/core/i18n';
  ` },
  bundle: true, write: false, format: 'cjs', platform: 'node', external: ['*/rust-core'],
  loader: { '.md': 'text' },
}).outputFiles[0].text;

function renderer(t) {
  const mod = { exports: {} };
  const blocked = [];
  t.after(() => assert.deepEqual(blocked, []));
  const document = { createElement: element, createDocumentFragment: () => element('fragment') };
  new Function('module', 'exports', 'require', 'document', 'window', source)(mod, mod.exports, id => {
    assert.match(id, /\/rust-core$/);
    return new Proxy({}, { get(_, key) {
      blocked.push(String(key));
      throw new Error(`Native API unavailable: ${String(key)}`);
    } });
  }, document, { reading: {} });
  mod.exports.setLocale('zh-CN');
  return mod.exports;
}

test('同步指示器无原生时按主进程摘要区分结构分区、等待条目和待写回卡片', t => {
  const { syncIndicatorState, syncConflictCount } = renderer(t);
  const snapshot = {
    config: { enabled: true, peers: [{}] },
    status: { okPeers: 1, lastCheck: 100, pendingCounts: { listedStructure: 2, entries: 5, waiting: 3 } },
  };
  assert.equal(syncConflictCount(snapshot), 2);
  const indicator = syncIndicatorState(snapshot, 101);
  assert.equal(indicator.state, 'warning');
  assert.match(indicator.title, /2 项冲突待处理；3 张卡片待写回/);
  snapshot.status.contentPending = 9;
  assert.match(syncIndicatorState(snapshot, 101).title, /4 张卡片待写回/);
});

test('冲突面板无原生时合并主进程三类计数和设置摘要，仍渲染明细', async t => {
  const { createConflictManager } = renderer(t);
  const calls = [], updates = [];
  const hosts = { onCounts: counts => updates.push(counts) };
  for (const id of ['content', 'structure', 'schedule', 'settings']) hosts[id] = element('section');
  createConflictManager({ hosts, section: () => hosts.content, openConflicts: assert.fail, controls: {
    syncClearRatings: async () => [],
    syncConflictHistory: async () => ({ content: [], schedule: [] }),
    syncConflicts: async () => ({
      count: 9, counts: { content: 2, structure: 3, schedule: 4 },
      items: [{ nodeId: 'card', kind: 'content', versions: [{ id: 'v1', value: { title: '冲突样本' } }] }],
    }),
    syncSettingsConflicts: async flag => { calls.push(flag); return { items: [], count: 5 }; },
    syncResolveSettingsConflict: assert.fail,
  } });
  await nextTurn();
  assert.deepEqual(calls, [true]);
  assert.deepEqual(updates.at(-1), { content: 2, structure: 3, schedule: 4, settings: 5 });
  assert.ok(hosts.settings.all.some(node => node.textContent === '设置冲突 · 5 项'));
  assert.ok(hosts.content.all.some(node => node.textContent?.includes('冲突样本')));
});
