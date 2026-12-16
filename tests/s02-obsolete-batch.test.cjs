/** 直接连接冲突文件模块与 Worker 处理器，只替换底层资料库。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const code = require('esbuild').buildSync({
  stdin: {
    contents: "export {SYNC_HANDLERS} from './worker/handlers/sync'; export {createConflictFiles} from './sync/conflicts/conflict-files';",
    resolveDir: join(__dirname, '../src'),
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
}).outputFiles[0].text;
const mod = { exports: {} };
new Function('module', 'exports', 'require', code)(mod, mod.exports, require);
const { SYNC_HANDLERS, createConflictFiles } = mod.exports;

test('批量检查只过滤已解决和过期项，保留争议，缺字段时仅补查对应项', async t => {
  const dataDir = fs.mkdtempSync(join(tmpdir(), 'obsolete-batch-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const state = JSON.stringify({ dueAt: '2026-01-01T00:00:00Z', state: 2 });
  const rows = ['open', 'expired', 'resolved', 'dispute'].map((nodeId, i) => {
    const op = id => ({ id, nodeId, kind: 'fsrs', afterState: state });
    const detail = { nodeId, opAt: 100, local: op('L' + i), incoming: op('R' + i) };
    return { file: '2026-01-01T00-00-00-000Z_' + String(i).padStart(20, '0') + '.json', detail, at: 100 };
  });
  const [open, expired, resolved, dispute] = rows;
  const local = { pair: ['L3', 'R3'], operationId: 'L3', at: 1 };
  const incoming = { ...local, operationId: 'R3' };
  const settings = new Map([
    ['syncResolution:' + resolved.file, { choice: 'local', operationId: 'L2', at: 1 }],
    ['syncDecision:' + JSON.stringify(local.pair), local],
    ['syncDecisionDispute:' + JSON.stringify([...local.pair, 'R3']), { local, incoming }],
  ]);
  const repository = {
    query: () => ({ get: () => undefined }),
    getSetting: key => settings.get(key) ?? null,
    sync: {
      listSettingsByGlob: () => rows.map(row => JSON.stringify(row)),
      getReviewSchedule: id => ({ state: id === 'open' ? state : '{}', due_at: Date.parse(JSON.parse(state).dueAt), stage: 2 }),
      getReviewState: () => JSON.stringify({ lastReviewAt: '2026-02-01T00:00:00Z' }),
      getReadingLastReadAt: () => 0,
    },
  };
  const invoke = (action, body = {}) => SYNC_HANDLERS[action]({ repository }, body, body);
  const legacy = await invoke('syncConflictResolutions', { items: rows });
  assert.deepEqual(legacy[open.file], { resolution: null, dispute: null });
  assert.deepEqual(legacy[dispute.file].dispute, { local, incoming });
  const counts = [], calls = [];
  let omitExpired = false;
  const files = createConflictFiles({
    dataDir,
    writeLog() {},
    onConflictCount: count => counts.push(count),
    async call(action, payload) {
      calls.push(action);
      const result = await invoke(action, payload);
      if (action === 'syncConflictResolutions') {
        assert.equal(payload.checkObsolete, true);
        assert.equal(result[open.file].obsolete, false);
        assert.equal(result[expired.file].obsolete, true);
        assert.equal(result[resolved.file].obsolete, undefined);
        assert.equal(result[dispute.file].obsolete, undefined);
        if (omitExpired) delete result[expired.file].obsolete;
      }
      if (action === 'syncConflictObsolete') assert.equal(payload.conflict.nodeId, 'expired');
      return result;
    },
  });
  const batch = ['syncConflictRecords', 'syncConflictResolutions'];
  assert.equal(await files.refreshScheduleCount(), true);
  assert.deepEqual(calls, batch);
  calls.length = 0;
  omitExpired = true;
  assert.equal(await files.refreshScheduleCount(), true);
  assert.deepEqual(calls, [...batch, 'syncConflictObsolete']);
  assert.deepEqual(counts, [2, 2]);
});
