// 09 同步：全局设置整套只读快照的原生 domainCallJson 契约（仅限 FSRS-6）。
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const { join, resolve } = require('node:path');
const { test } = require('node:test');

const core = require(
  process.env.KASANERI_CORE_PATH
    ? resolve(process.env.KASANERI_CORE_PATH)
    : join(__dirname, '../native', `kasaneri-core.${process.platform}-${process.arch}.node`),
);
const defaults = JSON.parse(
  readFileSync(join(__dirname, '../core-rs/crates/kn-storage-v48/src/synced_defaults.json'), 'utf8'),
);
const SYNC_KEYS = Object.keys(defaults);
const HEX64 = /^[0-9a-f]{64}$/;

const plan = args => JSON.parse(core.domainCallJson('planSettingExport', JSON.stringify(args)));
const base = () => ({ complete: true, preferredDeviceId: 'A', settings: { ...defaults }, meta: [] });

function hash(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

test('整套导出是只读完整快照：白名单 43 键、附加本机私有项不入包、版本为 64 位十六进制', () => {
  const settings = {
    ...defaults,
    fontSize: 22,
    theme: 'dark',
    settingsLocalDeviceId: 'private-device',
    syncSecret: 'private-secret',
  };
  const snap = plan(base());
  const withPrivate = plan({ ...base(), settings });
  assert.deepEqual(Object.keys(snap), ['schema', 'sourceDeviceId', 'values', 'versions', 'version']);
  assert.equal(snap.schema, 1);
  assert.equal(snap.sourceDeviceId, 'A');
  assert.equal(Object.keys(snap.values).length, 43);
  assert.deepEqual(snap.values, defaults);
  assert.deepEqual(snap.versions, []);
  assert.match(snap.version, HEX64);
  assert.equal(withPrivate.version, snap.version);
  assert.deepEqual(withPrivate.values, defaults);
  assert.equal(hash({ schema: 1, sourceDeviceId: 'A', values: snap.values, versions: [] }), snap.version);
});

test('改值改变版本，来源设备改变版本，元数据逐键版本保持原作者与祖先', () => {
  const original = plan(base());
  const changed = { ...defaults, desiredRetention: 0.85 };
  const modified = plan({ ...base(), settings: changed });
  assert.notEqual(modified.version, original.version);
  assert.equal(modified.values.desiredRetention, 0.85);
  assert.deepEqual(modified.versions, []);

  const otherSource = plan({ ...base(), settings: changed, preferredDeviceId: 'B' });
  assert.equal(otherSource.sourceDeviceId, 'B');
  assert.notEqual(otherSource.version, modified.version);

  const meta = [
    {
      key: 'desiredRetention',
      updatedAt: 1700000000000,
      deviceId: 'origin',
      valueHash: hash(0.85),
      ancestors: ['1:origin:abcdef0123456789'],
    },
    {
      key: 'newPerDay',
      updatedAt: 1700000000001,
      deviceId: 'peer',
      valueHash: hash(defaults.newPerDay),
      ancestors: [],
    },
    { key: 'fontSize', updatedAt: 1, deviceId: 'ignored', valueHash: hash(22), ancestors: [] },
  ];
  const withMeta = plan({ ...base(), settings: changed, meta });
  assert.equal(withMeta.sourceDeviceId, 'A');
  assert.deepEqual(
    withMeta.versions.map(item => item.key),
    ['desiredRetention', 'newPerDay'],
  );
  assert.equal(withMeta.versions[0].deviceId, 'origin');
  assert.deepEqual(withMeta.versions[0].ancestors, ['1:origin:abcdef0123456789']);
  assert.equal(withMeta.versions[1].deviceId, 'peer');
  assert.notEqual(withMeta.version, modified.version);
  assert.match(withMeta.version, HEX64);
});

test('缺少来源设备拒绝，旧默认导出仍为空数组，键顺序在多次调用间稳定', () => {
  for (const preferredDeviceId of [undefined, '', '   ']) {
    const args = base();
    if (preferredDeviceId === undefined) delete args.preferredDeviceId;
    else args.preferredDeviceId = preferredDeviceId;
    assert.throws(() => plan(args));
  }
  const legacy = plan({ settings: { ...defaults }, meta: [], preferredDeviceId: 'A' });
  assert.deepEqual(legacy, { snapshots: [], metaWrites: [], deviceIdToPersist: null });

  const reordered = Object.fromEntries(Object.entries(defaults).reverse());
  const snapshot = plan({ ...base(), settings: reordered });
  assert.deepEqual(Object.keys(snapshot.values), SYNC_KEYS);
  assert.equal(snapshot.version, plan(base()).version);
});

test('整套导出不能用缺项或过期元数据生成候选', () => {
  const missing = base();
  delete missing.settings.newPerDay;
  assert.throws(() => plan(missing));
  const stale = { key: 'newPerDay', updatedAt: 2, deviceId: 'B', valueHash: hash(33), ancestors: [] };
  assert.throws(() => plan({ ...base(), meta: [stale] }));
});
