/** 排程冲突计数刷新只读，迟到的列表查询不能覆盖较新的计数。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const code = require('esbuild').buildSync({
  entryPoints: [join(__dirname, '../src/sync/conflicts/conflict-files.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
}).outputFiles[0].text;
const mod = { exports: {} };
new Function('module', 'exports', 'require', code)(mod, mod.exports, require);
const { createConflictFiles } = mod.exports;

function record(n) {
  const file = '2026-01-01T00-00-00-000Z_' + String(n).padStart(20, '0') + '.json';
  const detail = { nodeId: 'card-' + n, local: { id: 'local-' + n }, incoming: { id: 'remote-' + n } };
  return { file, detail, at: n, peer: 'peer', archived: false };
}

function fixture(t) {
  const dataDir = fs.mkdtempSync(join(tmpdir(), 'schedule-count-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 }));
  const counts = [], writes = [], logs = [];
  const db = { records: [], resolutions: {}, obsolete: new Set() };
  const files = createConflictFiles({
    dataDir,
    writeLog: (scope, detail) => logs.push({ scope, detail }),
    onConflictCount: n => counts.push(n),
    async call(action, payload) {
      if (action === db.fail) throw Error('read failed');
      if (action === 'syncConflictRecords') {
        db.started?.resolve();
        return db.records;
      }
      if (action === 'syncConflictResolutions') {
        return Object.fromEntries(
          payload.items
            .filter(({ file }) => /^[0-9TZ-]+_[a-f0-9]{20}\.json$/.test(file))
            .map(({ file }) => [file, { resolution: null, dispute: null, ...db.resolutions[file] }]),
        );
      }
      if (action === 'syncConflictObsolete') return db.obsolete.has(payload.conflict.nodeId);
      writes.push(action);
      throw Error(action);
    },
  });
  return { files, counts, writes, logs, db };
}

test('只读刷新合并文件和数据库，计入争议，排除已解决、过期和缺少卡号的记录', async t => {
  const { files, counts, writes, logs, db } = fixture(t);
  const [open, dispute, resolved, obsolete] = [1, 2, 3, 4].map(record);
  const onlyInDb = record(6);
  db.records = [dispute, resolved, obsolete, onlyInDb];
  const resolution = row => ({ choice: 'local', at: 10, operationId: row.detail.local.id });
  const pair = [dispute.detail.local.id, dispute.detail.incoming.id];
  db.resolutions[dispute.file] = {
    resolution: resolution(dispute),
    dispute: {
      local: { pair, operationId: pair[0], at: 10, round: 0 },
      incoming: { pair, operationId: pair[1], at: 11, round: 0 },
    },
  };
  db.resolutions[resolved.file] = { resolution: resolution(resolved) };
  db.obsolete.add(obsolete.detail.nodeId);
  fs.mkdirSync(files.conflictsDir);
  for (const row of [open, dispute, resolved, obsolete, record(5)]) {
    fs.writeFileSync(join(files.conflictsDir, row.file), JSON.stringify(row.at === 5 ? {} : row.detail));
  }
  const disk = () => fs.readdirSync(files.conflictsDir).sort().map(name => [
    name, fs.readFileSync(join(files.conflictsDir, name), 'utf8'),
  ]);
  const before = disk();
  assert.equal(await files.refreshScheduleCount(), true);
  assert.deepEqual(counts, [3]);
  db.resolutions[dispute.file] = { resolution: resolution(dispute) };
  db.obsolete.add(onlyInDb.detail.nodeId);
  db.obsolete.add(open.detail.nodeId);
  assert.equal(await files.refreshScheduleCount(), true);
  assert.deepEqual(counts, [3, 0]);
  assert.deepEqual(writes, []);
  assert.deepEqual(logs, []);
  assert.deepEqual(disk(), before);
});

test('只读刷新不创建目录，任一步读取失败都不发布计数', async t => {
  const { files, counts, writes, logs, db } = fixture(t);
  db.records = [record(1)];
  assert.equal(await files.refreshScheduleCount(), true);
  assert.deepEqual(counts, [1]);
  for (const action of ['syncConflictRecords', 'syncConflictResolutions', 'syncConflictObsolete']) {
    db.fail = action;
    const prior = logs.length;
    assert.equal(await files.refreshScheduleCount(), false);
    assert.equal(logs.length, prior + 1);
    assert.deepEqual(counts, [1], db.fail);
  }
  assert.deepEqual(writes, []);
  assert.equal(fs.existsSync(files.conflictsDir), false);
});

for (const method of ['listScheduleConflicts', 'refreshScheduleCount']) {
  test(method + ' 晚到时不能覆盖新的冲突数', { timeout: 5000 }, async t => {
    const { files, counts, logs, db } = fixture(t);
    db.started = Promise.withResolvers();
    const delayed = Promise.withResolvers();
    db.records = delayed.promise;
    const old = files[method]();
    await db.started.promise;
    db.records = [];
    try {
      assert.equal(await files.refreshScheduleCount(), true);
      assert.deepEqual(counts, [0]);
    } finally {
      delayed.resolve([record(1)]);
    }
    const result = await old;
    if (method === 'refreshScheduleCount') assert.equal(result, false);
    assert.deepEqual(counts, [0]);
    assert.deepEqual(logs, []);
  });
}

test('裁决缺项或类型错误时只读刷新保留上次计数', async t => {
  const dataDir = fs.mkdtempSync(join(tmpdir(), 'count-invalid-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const row = record(1);
  const counts = [], writes = [], logs = [];
  let answer = { resolution: null, dispute: null };
  const files = createConflictFiles({
    dataDir,
    onConflictCount: n => counts.push(n),
    writeLog: scope => logs.push(scope),
    async call(action) {
      if (action === 'syncConflictRecords') return [row];
      if (action === 'syncConflictResolutions') return { [row.file]: answer };
      if (action === 'syncConflictObsolete') return false;
      writes.push(action);
    },
  });
  assert.equal(await files.refreshScheduleCount(), true);
  const bad = [
    { dispute: null },
    { resolution: { choice: 'local', at: 1, operationId: row.detail.local.id } },
    { resolution: 'local', dispute: null },
    { resolution: null, dispute: false },
  ];
  for (const value of bad) {
    answer = value;
    assert.equal(await files.refreshScheduleCount(), false, JSON.stringify(value));
  }
  assert.equal(logs.length, bad.length);
  assert.deepEqual(counts, [1]);
  assert.deepEqual(writes, []);
});

test('冲突文件损坏时只读刷新保留计数和文件原文', async t => {
  const { files, counts, writes, logs, db } = fixture(t);
  db.records = [record(1)];
  assert.equal(await files.refreshScheduleCount(), true);
  db.records = [];
  fs.mkdirSync(files.conflictsDir);
  const file = join(files.conflictsDir, record(2).file);
  fs.writeFileSync(file, '{"nodeId":');
  assert.equal(await files.refreshScheduleCount(), false);
  assert.deepEqual(counts, [1]);
  assert.equal(logs.length, 1);
  assert.deepEqual(writes, []);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"nodeId":');
});

for (const damaged of ['{"nodeId":', 'null']) {
  test('完整列表保留损坏原件和同名历史，仍显示数据库冲突 ' + damaged, async t => {
    const { files, counts, writes, db } = fixture(t);
    const valid = record(1);
    db.records = [valid];
    const name = record(2).file;
    const source = join(files.conflictsDir, name);
    const archive = join(files.conflictsDir, 'resolved', name);
    const original = JSON.stringify(record(2).detail);
    fs.mkdirSync(join(files.conflictsDir, 'resolved'), { recursive: true });
    fs.writeFileSync(source, damaged);
    fs.writeFileSync(archive, original);
    const items = await files.listScheduleConflicts();
    assert.deepEqual(items.map(item => item.file), [valid.file]);
    assert.deepEqual(items[0].detail, valid.detail);
    assert.equal(fs.readFileSync(source, 'utf8'), damaged);
    assert.equal(fs.readFileSync(archive, 'utf8'), original);
    assert.deepEqual(writes, []);
    assert.deepEqual(counts, []);
  });
}

for (const unreadable of [true, false]) {
  const title = unreadable ? '目录读取失败时不按数据库裁决归档同名原件' : '反复查询同名历史时保留旧档和已解决原件，不重复报告 EEXIST';
  test(title, async t => {
    const dataDir = fs.mkdtempSync(join(tmpdir(), 'schedule-archive-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 }));
    const row = record(1);
    const source = join(dataDir, 'conflicts', row.file);
    const archive = join(dataDir, 'conflicts', 'resolved', row.file);
    const original = unreadable ? '{"nodeId":' : JSON.stringify(row.detail);
    const prior = JSON.stringify({ ...row.detail, peer: 'earlier' });
    fs.mkdirSync(join(dataDir, 'conflicts', 'resolved'), { recursive: true });
    fs.writeFileSync(source, original);
    if (!unreadable) fs.writeFileSync(archive, prior);
    const io = {
      ...fs,
      readdirSync(path, ...args) {
        if (unreadable && path === join(dataDir, 'conflicts')) {
          throw Object.assign(Error('Directory read failed'), { code: 'EIO' });
        }
        return fs.readdirSync(path, ...args);
      },
    };
    const isolated = { exports: {} };
    new Function('module', 'exports', 'require', code)(isolated, isolated.exports, id => id === 'node:fs' ? io : require(id));
    const writes = [], counts = [], archiveErrors = [];
    const files = isolated.exports.createConflictFiles({
      dataDir,
      onConflictCount: count => counts.push(count),
      writeLog(scope, detail) {
        if (scope === 'sync:conflict-archive') archiveErrors.push(detail);
      },
      async call(action) {
        if (action === 'syncConflictRecords') return [row];
        if (action === 'syncConflictResolutions') {
          const resolution = { choice: 'local', at: 10, operationId: row.detail.local.id };
          return { [row.file]: { resolution, dispute: null } };
        }
        writes.push(action);
      },
    });
    assert.deepEqual(await files.listScheduleConflicts(), []);
    assert.equal(writes.includes('syncArchiveConflict'), false);
    assert.equal(fs.readFileSync(source, 'utf8'), original);
    if (unreadable) assert.equal(fs.existsSync(archive), false);
    else {
      assert.equal(fs.readFileSync(archive, 'utf8'), prior);
      const initialErrors = archiveErrors.length;
      for (let i = 0; i < 3; i++) {
        assert.deepEqual(await files.listScheduleConflicts(), []);
        assert.equal(archiveErrors.length, initialErrors);
        assert.deepEqual(fs.readFileSync(source), Buffer.from(original));
        assert.deepEqual(fs.readFileSync(archive), Buffer.from(prior));
      }
      assert.deepEqual(counts, [0, 0, 0, 0]);
      assert.equal(writes.includes('syncArchiveConflict'), false);
    }
  });
}

test('已归档记录同名文件错置时不重复显示另一张卡，旧按钮无法读取错置项', async t => {
  const { files, counts, writes, db } = fixture(t);
  const archived = { ...record(1), archived: true, referenceOnly: true, peer: '' };
  const open = record(2);
  db.records = [archived, open];
  const source = join(files.conflictsDir, archived.file);
  const archive = join(files.conflictsDir, 'resolved', archived.file);
  const wrong = JSON.stringify({ ...open.detail, peer: 'other' });
  const prior = JSON.stringify(archived.detail);
  fs.mkdirSync(join(files.conflictsDir, 'resolved'), { recursive: true });
  fs.writeFileSync(source, wrong);
  fs.writeFileSync(archive, prior);
  assert.equal(await files.refreshScheduleCount(), true);
  const items = await files.listScheduleConflicts();
  assert.deepEqual(items.map(item => item.file), [open.file]);
  assert.equal(items[0].selectable, true);
  assert.deepEqual(await files.readScheduleConflict(open.file), open.detail);
  await assert.rejects(files.readScheduleConflict(archived.file));
  assert.deepEqual(counts, [1, 1]);
  assert.deepEqual(writes, []);
  assert.equal(fs.readFileSync(source, 'utf8'), wrong);
  assert.equal(fs.readFileSync(archive, 'utf8'), prior);
});

test('verifyScheduleSource 缺少磁盘副本时使用库中原件，允许同一操作对更换地址', async t => {
  const { verifyScheduleSource } = mod.exports;
  const { files, db } = fixture(t);
  const row = record(1);
  Object.assign(row.detail, { opId: row.detail.incoming.id, opAt: 20, localAt: 10 });
  db.records = [row];
  const dir = files.conflictsDir;
  fs.mkdirSync(dir);
  assert.doesNotThrow(() => verifyScheduleSource(dir, row));
  assert.deepEqual(await files.readScheduleConflict(row.file), row.detail);
  const path = join(dir, row.file);
  const copy = { ...row.detail, peer: '127.0.0.1:4321' };
  fs.writeFileSync(path, JSON.stringify(copy));
  assert.doesNotThrow(() => verifyScheduleSource(dir, row));
  assert.deepEqual(await files.readScheduleConflict(row.file), row.detail);
  for (const change of [
    { nodeId: 'card-2' },
    { opId: 'remote-2' },
    { opAt: 21 },
    { localAt: 11 },
    { local: { id: 'local-2' } },
    { incoming: { id: 'remote-2' } },
  ]) {
    fs.writeFileSync(path, JSON.stringify({ ...copy, ...change }));
    assert.throws(() => verifyScheduleSource(dir, row), JSON.stringify(change));
  }
  for (const text of ['{"nodeId":', 'null']) {
    fs.writeFileSync(path, text);
    assert.throws(() => verifyScheduleSource(dir, row));
    assert.equal(fs.readFileSync(path, 'utf8'), text);
  }
});

test('verifyScheduleSource 读取原件遇到 EIO 时拒绝操作', t => {
  const { files } = fixture(t);
  const row = record(1);
  const path = join(files.conflictsDir, row.file);
  fs.mkdirSync(files.conflictsDir);
  fs.writeFileSync(path, JSON.stringify(row.detail));
  const io = {
    ...fs,
    readFileSync(file, ...args) {
      if (file === path) throw Object.assign(Error('Read failed'), { code: 'EIO' });
      return fs.readFileSync(file, ...args);
    },
  };
  const isolated = { exports: {} };
  new Function('module', 'exports', 'require', code)(isolated, isolated.exports, id => id === 'node:fs' ? io : require(id));
  assert.throws(() => isolated.exports.verifyScheduleSource(files.conflictsDir, row));
  assert.equal(fs.readFileSync(path, 'utf8'), JSON.stringify(row.detail));
});

test('冲突目录被普通文件占用时允许从库恢复，目录正常或不可读时保持拦截', t => {
  const { files } = fixture(t);
  const row = record(1);
  const dir = files.conflictsDir;
  const path = join(dir, row.file);
  const verify = codeName => {
    const io = {
      ...fs,
      readFileSync(file, ...args) {
        if (file === path) throw Object.assign(Error('Read failed'), { code: codeName });
        return fs.readFileSync(file, ...args);
      },
    };
    const isolated = { exports: {} };
    new Function('module', 'exports', 'require', code)(isolated, isolated.exports, id => id === 'node:fs' ? io : require(id));
    isolated.exports.verifyScheduleSource(dir, row);
  };
  fs.writeFileSync(dir, 'occupied');
  assert.doesNotThrow(() => verify('ENOTDIR'));
  assert.throws(() => verify('EACCES'));
  assert.throws(() => verify('EIO'));
  assert.equal(fs.readFileSync(dir, 'utf8'), 'occupied');
  fs.unlinkSync(dir);
  fs.mkdirSync(dir);
  fs.writeFileSync(path, JSON.stringify(row.detail));
  assert.throws(() => verify('ENOTDIR'));
  assert.equal(fs.readFileSync(path, 'utf8'), JSON.stringify(row.detail));
});
