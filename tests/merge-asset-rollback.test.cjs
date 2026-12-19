const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join, dirname } = require('node:path');
const { tmpdir } = require('node:os');
const { createHash } = require('node:crypto');
const { Repository, mergeLibraryIntoRepository } = require('../dist/storage-test.cjs');

function setup(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'kn-asset-rollback-'));
  const source = new Repository(join(root, 'from'));
  const target = new Repository(join(root, 'to'));
  t.after(() => {
    source.close();
    target.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const bytes = Buffer.from('synthetic');
  const id = createHash('sha256').update(bytes).digest('hex');
  const relativePath = id.slice(0, 2) + '/' + id + '.png';
  const record = { id, size: bytes.length, filename: 'x.png', relativePath, mime: 'image/png' };
  source.registerAsset(record);
  const from = join(source.dataDir, 'assets', relativePath);
  const to = join(target.dataDir, 'assets', relativePath);
  fs.mkdirSync(dirname(from), { recursive: true });
  fs.writeFileSync(from, bytes);
  const parentId = source.ensureDefaultFolder();
  source.create({ parentId, kind: 'material', title: 'x', content: '![[asset:' + id + ']]' });
  target.ensureDefaultFolder();
  const merge = () => mergeLibraryIntoRepository(target, source.dataDir, 'synthetic');
  const interrupt = () => target.db.exec("CREATE TEMP TRIGGER fail BEFORE INSERT ON main.nodes WHEN NEW.title='x' BEGIN SELECT RAISE(ABORT,'merge-fault'); END");
  return { root, source, target, merge, interrupt, record, from, to, bytes };
}

test('附件复制后写卡失败仅回收本次新文件，解除故障后可重试', t => {
  const { target, merge, interrupt, record, from, to, bytes } = setup(t);
  interrupt();
  assert.throws(merge, /merge-fault/);
  assert.equal(fs.existsSync(to), false);
  assert.ok(!target.getAsset(record.id));
  assert.deepEqual(fs.readFileSync(from), bytes);
  target.db.exec('DROP TRIGGER temp.fail');
  assert.equal(merge().assets, 1);
  assert.deepEqual(fs.readFileSync(to), bytes);
  assert.ok(target.getAsset(record.id));
});

test('嵌套合库释放保存点后外层失败也要回收，清理异常不能覆盖原错', t => {
  const { target, merge, to } = setup(t);
  assert.throws(() => target.transaction(() => {
    merge();
    assert.ok(fs.existsSync(to));
    target.onRollback(() => { throw Error('cleanup-error'); });
    throw Error('outer-failure');
  }), /outer-failure/);
  assert.equal(fs.existsSync(to), false);
});

test('保存点回滚只处理内层新增附件，外层仍可提交', t => {
  const { target, merge, interrupt, to } = setup(t);
  let undone = false;
  target.transaction(() => {
    target.onRollback(() => { undone = true; });
    interrupt();
    assert.throws(merge, /merge-fault/);
    assert.equal(fs.existsSync(to), false);
    target.db.exec('DROP TRIGGER temp.fail');
    merge();
  });
  assert.equal(undone, false);
  assert.ok(fs.existsSync(to));
});

test('目标已存在或回滚前被替换时都不删除', t => {
  const { target, merge, to } = setup(t);
  fs.mkdirSync(dirname(to), { recursive: true });
  fs.writeFileSync(to, 'prior');
  const stop = () => { throw Error('later'); };
  assert.throws(() => target.transaction(() => { merge(); stop(); }), /later/);
  assert.equal(fs.readFileSync(to, 'utf8'), 'prior');
  fs.unlinkSync(to);
  assert.throws(() => target.transaction(() => {
    merge();
    fs.renameSync(to, to + '.moved');
    fs.writeFileSync(to, 'replacement');
    stop();
  }), /later/);
  assert.equal(fs.readFileSync(to, 'utf8'), 'replacement');
});

test('目标旧登记缺文件时补齐附件，回滚不得破坏原登记', t => {
  const { target, record, merge, to, bytes } = setup(t);
  target.registerAsset(record);
  assert.throws(() => target.transaction(() => { merge(); throw Error('stop'); }), /stop/);
  assert.ok(target.getAsset(record.id));
  assert.deepEqual(fs.readFileSync(to), bytes);
});

test('合库目标提交后上层异常不得触发补偿', t => {
  const { target, merge, to, bytes, record } = setup(t);
  const transaction = target.transaction.bind(target);
  target.transaction = fn => { transaction(fn); throw Error('after-commit'); };
  assert.throws(merge, /after-commit/);
  assert.deepEqual(fs.readFileSync(to), bytes);
  assert.ok(target.getAsset(record.id));
});

test('拒绝非相对附件路径，不登记到接收库', t => {
  const { source, target, merge, record } = setup(t);
  for (const invalid of ['../outside', '..\\outside', '/abs', 'C:\\abs', 'x/../y', 'x:alt', 'NUL.txt']) {
    source.query('UPDATE assets SET relative_path=? WHERE id=?').run(invalid, record.id);
    assert.throws(merge);
    assert.ok(!target.getAsset(record.id));
  }
});

test('拒绝来源及目标附件目录联接，不改动联接目标', t => {
  const { root, target, merge, to, from } = setup(t);
  const other = join(root, 'other');
  fs.mkdirSync(other);
  const link = path => fs.symlinkSync(other, path, process.platform === 'win32' ? 'junction' : 'dir');
  fs.mkdirSync(dirname(dirname(to)), { recursive: true });
  link(dirname(to));
  assert.throws(merge);
  assert.deepEqual(fs.readdirSync(other), []);
  fs.unlinkSync(dirname(to));
  fs.renameSync(dirname(from), dirname(from) + '-original');
  link(dirname(from));
  assert.throws(merge);
  assert.deepEqual(fs.readdirSync(other), []);
  assert.equal(target.query('SELECT COUNT(*) n FROM assets').get().n, 0);
});

test('同一附件已有旧版平铺登记时补到原路径，不创建未登记副本', t => {
  const { target, record, merge, to, bytes } = setup(t);
  const flat = record.id + '.png';
  target.registerAsset({ ...record, relativePath: flat });
  assert.equal(merge().assets, 0);
  assert.equal(fs.existsSync(to), false);
  assert.deepEqual(fs.readFileSync(join(target.dataDir, 'assets', flat)), bytes);
});
