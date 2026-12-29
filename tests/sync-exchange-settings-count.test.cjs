const test = require('node:test');
const assert = require('node:assert/strict');
const { resolve } = require('node:path');
const { outputFiles } = require('esbuild').buildSync({
  entryPoints: [resolve(__dirname, '../src/sync/runtime/deck-settings.ts')],
  platform: 'node', format: 'cjs', bundle: true, write: false,
});
const mod = { exports: {} };
new Function('module', 'exports', 'require', outputFiles[0].text)(mod, mod.exports, require);

async function exchange(globalKeys, deckKeys) {
  const pages = [];
  const call = async (action, body) => {
    if (action === 'syncSettingsExport') return [];
    assert.equal(action, 'syncSettingsReceive');
    if (body.deckSettings) pages.push(body.snapshots.map(s => s.key));
    return {
      applied: ['local'], rejected: 0, skipped: 0,
      conflicts: body.snapshots.map(local => local.key ? { local } : {}),
    };
  };
  const post = async (_path, body) => ({
    snapshots: (body.deckSettings ? deckKeys : globalKeys).map(key => ({
      key, value: body.deckSettings ? 'x'.repeat(13000) : 1,
    })),
    received: { applied: ['remote'] },
  });
  const result = await mod.exports.exchangeSettings(call, post, 'peer',
    { deviceId: 'id', deviceName: 'local' }, new AbortController().signal, !!deckKeys);
  return { result, pages };
}

test('仅交换全局设置时多个冲突键只计一次', async () => {
  const { result } = await exchange(['newCardsPerDay', 'reviewLimit']);
  assert.deepEqual(result, { localApplied: 1, remoteApplied: 1, conflictCount: 1 });
});

test('跨页同牌组只计一次，另一牌组与全局各计一次', async () => {
  const keys = ['deckOverrides:a', 'deckOverrides:b', 'deckOverrides:a'];
  const { result, pages } = await exchange(['newCardsPerDay', 'reviewLimit'], keys);
  assert.deepEqual(pages, keys.map(key => [key]));
  assert.deepEqual(result, { localApplied: 4, remoteApplied: 1, conflictCount: 3 });
});

test('缺少 local.key 的存量冲突逐条计入', async () => {
  const { result } = await exchange([null, null, 'reviewLimit'], [null]);
  assert.equal(result.conflictCount, 4);
});
