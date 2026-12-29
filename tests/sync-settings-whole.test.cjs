// 09 同步：全局设置整套 43 键快照的交换、版本校验、原子裁决与 HTTP/Worker 协议回归。
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { Worker } = require('node:worker_threads');
const {
  DatabaseClient,
  Repository,
  StudyService,
  DEFAULT_SETTINGS,
  SYNC_SETTING_KEYS,
  settingsHash,
  createSyncHttpServer,
  createSyncRequestVerifier,
  syncPeerPost,
} = require('../dist/storage-test.cjs');

const dirs = [];
function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'kasaneri-whole-settings-'));
  dirs.push(dir);
  return new Repository(join(dir, 'library'), join(dir, 'trash'));
}
test.after(() => {
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function syncValues(patch = {}) {
  return Object.fromEntries(
    SYNC_SETTING_KEYS.map(key => [key, patch[key] !== undefined ? patch[key] : DEFAULT_SETTINGS[key]]),
  );
}

function metaEntry(key, values, updatedAt, deviceId, ancestors = []) {
  return { key, updatedAt, deviceId, valueHash: settingsHash(values[key]), ancestors };
}

function makeWhole(patch = {}, versions = [], sourceDeviceId = 'peer-a') {
  const values = syncValues(patch);
  const whole = { schema: 1, sourceDeviceId, values, versions };
  whole.version = settingsHash({
    schema: 1,
    sourceDeviceId,
    values,
    versions,
  });
  return whole;
}

test('整套快照接收：默认快进、幂等、保留本机专属设置，非法快照拒绝且不写入', async () => {
  const db = repo();
  try {
    db.localSettingsDeviceId('here');
    db.setSetting('studySettings', { ...DEFAULT_SETTINGS, fontSize: 22, theme: 'light' });
    const whole = makeWhole({ desiredRetention: 0.88, newPerDay: 25 });
    const applied = db.receiveSyncedSettings(whole, 'peer-a', 'here');
    assert.deepEqual(applied.applied, ['desiredRetention', 'newPerDay']);
    assert.deepEqual(applied.conflicts, []);
    assert.equal(applied.rejected, 0);
    const stored = db.getSetting('studySettings');
    assert.equal(stored.desiredRetention, 0.88);
    assert.equal(stored.newPerDay, 25);
    assert.equal(stored.fontSize, 22);
    assert.equal(stored.theme, 'light');

    const repeat = db.receiveSyncedSettings(whole, 'peer-a', 'here');
    assert.deepEqual(repeat, { applied: [], conflicts: [], skipped: 1, rejected: 0 });

    const before = db.getSetting('studySettings');
    const metaBefore = db.query('SELECT * FROM settings_meta ORDER BY key').all();
    const fsrs7 = makeWhole({ desiredRetention: 0.9 });
    fsrs7.values.fsrsVersion = 'FSRS-7';
    fsrs7.version = settingsHash({
      schema: 1,
      sourceDeviceId: fsrs7.sourceDeviceId,
      values: fsrs7.values,
      versions: fsrs7.versions,
    });
    assert.equal(db.receiveSyncedSettings(fsrs7, 'peer-a', 'here').rejected, 1);
    const missing = makeWhole({ desiredRetention: 0.9 });
    delete missing.values.newPerDay;
    assert.equal(db.receiveSyncedSettings(missing, 'peer-a', 'here').rejected, 1);
    const tampered = makeWhole({ desiredRetention: 0.9 });
    tampered.values.desiredRetention = 0.91;
    assert.equal(db.receiveSyncedSettings(tampered, 'peer-a', 'here').rejected, 1);
    assert.deepEqual(db.getSetting('studySettings'), before);
    assert.deepEqual(db.query('SELECT * FROM settings_meta ORDER BY key').all(), metaBefore);
  } finally {
    db.close();
  }
});

test('整套快照冲突：整套计一个对象，本地继续编辑更新预览，原子裁决写入全部 43 键', () => {
  const db = repo();
  try {
    db.localSettingsDeviceId('here');
    const prev = { ...DEFAULT_SETTINGS };
    const base = { ...DEFAULT_SETTINGS, fontSize: 23, desiredRetention: 0.88 };
    db.recordSyncedSettingChanges(prev, base, 1000);
    db.setSetting('studySettings', base);
    const baseMeta = db.query("SELECT * FROM settings_meta WHERE key='desiredRetention'").get();
    const baseId = `${baseMeta.updated_at}:${baseMeta.device_id}:${baseMeta.value_hash.slice(0, 16)}`;
    const local = { ...base, desiredRetention: 0.84 };
    db.recordSyncedSettingChanges(base, local, 2000);
    db.setSetting('studySettings', local);
    const remoteValues = syncValues({ desiredRetention: 0.93 });
    const remote = makeWhole(
      { desiredRetention: 0.93 },
      [metaEntry('desiredRetention', remoteValues, 2500, 'peer-a', [baseId])],
      'peer-a',
    );
    const res = db.receiveSyncedSettings(remote, 'peer-a', 'here');
    assert.deepEqual(res.applied, []);
    assert.equal(res.conflicts.length, 1);
    assert.equal(res.conflicts[0].key, 'globalSettings');
    assert.match(res.conflicts[0].choiceKey, /^wholeChoice:[a-f0-9]{64}$/);
    assert.equal(db.getSetting('studySettings').desiredRetention, 0.84);
    const listed = db.listSettingsConflicts();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].key, 'globalSettings');
    assert.equal(listed[0].local.value.desiredRetention, 0.84);
    assert.equal(listed[0].remote.value.desiredRetention, 0.93);

    // 冲突未裁决时本地继续编辑，预览跟随最新本机值且旧令牌失效
    const edited = { ...local, desiredRetention: 0.86 };
    db.recordSyncedSettingChanges(local, edited, 3000);
    db.setSetting('studySettings', edited);
    const updated = db.listSettingsConflicts();
    assert.equal(updated.length, 1);
    assert.equal(updated[0].local.value.desiredRetention, 0.86);
    const conflictMeta = db.query("SELECT value_hash FROM settings_meta WHERE key='desiredRetention'").get();
    assert.equal(conflictMeta.value_hash, settingsHash(0.86));
    assert.throws(
      () => db.resolveSettingsConflict(res.conflicts[0].choiceKey, 'remote', 3500, 'here'),
      /设置冲突已变化/,
    );

    const now = 4000;
    const resolved = db.resolveSettingsConflict(updated[0].choiceKey, 'remote', now, 'here');
    assert.equal(resolved.key, 'globalSettings');
    assert.equal(resolved.value.desiredRetention, 0.93);
    const stored = db.getSetting('studySettings');
    assert.equal(stored.desiredRetention, 0.93);
    assert.equal(stored.fontSize, 23);
    assert.equal(db.listSettingsConflicts().length, 0);
    assert.equal(db.getSetting('settingsSyncConflict:globalSettings'), null);
    const meta = db.query('SELECT key,updated_at,device_id,value_hash FROM settings_meta ORDER BY key').all();
    assert.equal(meta.length, 43);
    for (const row of meta) {
      assert.equal(row.updated_at, now);
      assert.equal(row.device_id, 'here');
      assert.equal(row.value_hash, settingsHash(stored[row.key]));
    }
    // 裁决后对端旧快照再次到达不再冲突
    const replay = db.receiveSyncedSettings(remote, 'peer-a', 'here');
    assert.deepEqual(replay, { applied: [], conflicts: [], skipped: 1, rejected: 0 });
  } finally {
    db.close();
  }
});

test('Worker 动作支持整套快照导出、接收与冲突列表', async t => {
  const root = mkdtempSync(join(tmpdir(), 'kn-whole-worker-'));
  const libraryDir = join(root, 'library');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const client = new DatabaseClient(
    new Worker(join(__dirname, '../dist/worker.cjs'), {
      workerData: { libraryDir, trashDir: join(root, 'trash'), contentSync: true },
    }),
    () => {},
  );
  try {
    await client.ready;
    const whole = makeWhole({ desiredRetention: 0.87 });
    const received = await client.request('syncSettingsReceive', {
      whole,
      deviceId: 'here',
      peer: 'peer-a',
    });
    assert.deepEqual(received.applied, ['desiredRetention']);
    assert.deepEqual(received.conflicts, []);
    const exported = await client.request('syncSettingsExport', { deviceId: 'here', complete: true });
    assert.equal(exported.values.desiredRetention, 0.87);
    assert.equal(exported.versions.find(row => row.key === 'desiredRetention').deviceId, 'peer-a');
    assert.deepEqual(await client.request('syncSettingsConflicts'), []);
  } finally {
    await client.close();
  }
});

test('HTTP /sync/settings 整套快照双向交换，能力位与旧增量协议并存', async () => {
  const a = repo(),
    b = repo();
  const dir = mkdtempSync(join(tmpdir(), 'kasaneri-whole-http-'));
  dirs.push(dir);
  try {
    const sa = await StudyService.create(a, () => 50000);
    const sb = await StudyService.create(b, () => 50000);
    const secret = 'whole-settings-secret';
    const verify = createSyncRequestVerifier(join(dir, 'verify.sqlite'));
    const callB = async (action, payload) => {
      if (action === 'syncSettingsExport') {
        if (payload?.complete === true) return b.readGlobalSnapshot('dev-b');
        return b.exportSyncedSettings(payload?.deviceId);
      }
      if (action === 'syncSettingsReceive') {
        const res = b.receiveSyncedSettings(
          payload?.whole ?? payload?.snapshots ?? [],
          String(payload?.peer || ''),
          payload?.deviceId,
        );
        if (res.applied.length) await sb.reloadSettings(false);
        return res;
      }
      throw Error('unexpected action ' + action);
    };
    const server = createSyncHttpServer({
      contentSync: true,
      passphrase: () => secret,
      verify,
      waitForDatabase: async () => {},
      call: callB,
      getVersion: () => '0.10.0',
      deviceId: 'dev-b',
      promoteLegacyDecisions: async () => {},
      writeConflicts: async () => {},
      onError: err => {
        throw err;
      },
    });
    await new Promise(resolveListen => server.listen({ port: 0, host: '127.0.0.1' }, resolveListen));
    try {
      const { port } = server.address();
      const post = syncPeerPost(`127.0.0.1:${port}`, secret);
      const ping = await post('/sync/ping', {});
      assert.equal(ping.settingsSync, 1);
      assert.equal(ping.settingsWhole, 1);
      assert.equal(ping.scheduleChoices, 2);

      await sa.saveConfig({
        settings: { ...sa.config().settings, desiredRetention: 0.87 },
        shortcuts: sa.config().shortcuts,
      });
      a.exportSyncedSettings('dev-a');
      const wholeA = a.readGlobalSnapshot('dev-a');
      const reply = await post('/sync/settings', { whole: wholeA, peer: 'win-a' });
      assert.deepEqual(reply.received.applied, ['desiredRetention']);
      assert.equal(reply.whole.schema, 1);
      assert.equal(reply.whole.values.desiredRetention, 0.87);
      const appliedOnA = a.receiveSyncedSettings(reply.whole, '127.0.0.1', 'dev-a');
      assert.deepEqual(appliedOnA.applied, []);
      await sb.reloadSettings(false);
      assert.equal(sb.config().settings.desiredRetention, 0.87);

      // 双方各自修改不同设置键：整套为一个对象，产生整套冲突
      await sb.saveConfig({
        settings: { ...sb.config().settings, readingLaterDays: 5 },
        shortcuts: sb.config().shortcuts,
      });
      await sa.saveConfig({
        settings: { ...sa.config().settings, desiredRetention: 0.86 },
        shortcuts: sa.config().shortcuts,
      });
      const conflictReply = await post('/sync/settings', {
        whole: a.readGlobalSnapshot('dev-a'),
        peer: 'win-a',
      });
      assert.equal(conflictReply.received.conflicts.length, 1);
      assert.equal(conflictReply.received.conflicts[0].key, 'globalSettings');
      const bConflict = b.listSettingsConflicts();
      assert.equal(bConflict.length, 1);
      b.resolveSettingsConflict(bConflict[0].choiceKey, 'remote', 60000, 'dev-b');
      await sb.reloadSettings(false);
      assert.equal(sb.config().settings.desiredRetention, 0.86);

      // 旧增量包仍可用
      const legacy = await post('/sync/settings', { snapshots: [], peer: 'win-a' });
      assert.ok(Array.isArray(legacy.snapshots));
      // 无效整套包按拒绝计数，不半写
      const bad = await post('/sync/settings', { whole: { schema: 1 }, peer: 'win-a' });
      assert.equal(bad.received.rejected, 1);
    } finally {
      server.closeAllConnections?.();
      await new Promise(resolveClose => server.close(resolveClose));
    }
  } finally {
    a.close();
    b.close();
  }
});

test('exchangeSettings 在整套能力下走整套交换，导出非整套时回退旧增量', async () => {
  const { outputFiles } = require('esbuild').buildSync({
    entryPoints: [resolve(__dirname, '../src/sync/runtime/deck-settings.ts')],
    platform: 'node',
    format: 'cjs',
    bundle: true,
    write: false,
  });
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', outputFiles[0].text)(mod, mod.exports, require);
  const whole = makeWhole({ desiredRetention: 0.9 }, [], 'local');
  const remoteWhole = makeWhole({ desiredRetention: 0.85 }, [], 'remote');
  const actions = [];
  const call = async (action, body) => {
    actions.push([action, body]);
    if (action === 'syncSettingsExport') {
      if (body.complete === true) return whole;
      return [];
    }
    if (action === 'syncSettingsReceive') {
      return {
        applied: ['desiredRetention'],
        conflicts: [{ local: { key: 'globalSettings' } }],
        skipped: 0,
        rejected: 0,
      };
    }
    throw Error('unexpected ' + action);
  };
  const post = async (_path, body) => {
    assert.ok(body.whole);
    return { whole: remoteWhole, received: { applied: ['desiredRetention'] } };
  };
  const result = await mod.exports.exchangeSettings(
    call,
    post,
    'peer',
    { deviceId: 'id', deviceName: 'local' },
    new AbortController().signal,
    false,
    true,
  );
  assert.deepEqual(result, { localApplied: 1, remoteApplied: 1, conflictCount: 1 });
  assert.deepEqual(
    actions.map(([action, body]) => [action, body.complete === true || body.whole ? 'whole' : 'legacy']),
    [
      ['syncSettingsExport', 'whole'],
      ['syncSettingsReceive', 'whole'],
    ],
  );

  // 导出不是整套对象时回退既有增量路径
  const legacyCalls = [];
  const legacyCall = async (action, body) => {
    legacyCalls.push([action, body]);
    if (action === 'syncSettingsExport') return [];
    return { applied: [], conflicts: [], skipped: 0, rejected: 0 };
  };
  const legacyPost = async () => ({ snapshots: [], received: { applied: [] } });
  const fallback = await mod.exports.exchangeSettings(
    legacyCall,
    legacyPost,
    'peer',
    { deviceId: 'id', deviceName: 'local' },
    new AbortController().signal,
    false,
    true,
  );
  assert.deepEqual(fallback, { localApplied: 0, remoteApplied: 0, conflictCount: 0 });
  assert.deepEqual(
    legacyCalls.map(([action, body]) => [action, body.complete === true ? 'whole' : 'legacy']),
    [
      ['syncSettingsExport', 'whole'],
      ['syncSettingsExport', 'legacy'],
      ['syncSettingsReceive', 'legacy'],
    ],
  );
  assert.equal(legacyCalls[2][1].snapshots.length, 0);
});
