const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Repository, StudyService } = require('../dist/storage-test.cjs');

test('批量留存判断在逐卡与提交前检查抛错时整批回滚，重试成功', async t => {
  const root = mkdtempSync(join(tmpdir(), 'kn-hold-batch-'));
  const db = new Repository(join(root, 'library'));
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const study = await StudyService.create(db, () => Date.now());
  const folder = db.create({ kind: 'folder', title: '待办' }).node.id;
  const ids = ['a', 'b', 'c'].map(title => {
    const node = db.create({ parentId: folder, kind: 'topic', title }).node;
    study.register(node.id);
    return node.id;
  });
  const held = () => ids.map(id => Boolean(study.nodeState(id).hold));
  assert.deepEqual(held(), [false, false, false]);
  const tags = () => db.query("SELECT node_id, tag FROM node_tags WHERE tag='hold' ORDER BY node_id").all();
  const logs = () => db.query('SELECT count(*) AS n FROM study_operations').get().n;
  const beforeLogs = logs();

  let checks = 0;
  assert.throws(
    () => study.setHoldBatch(ids, true, undefined, () => {
      checks++;
      if (checks === 3) throw Error('hold-cancel');
    }),
    /hold-cancel/,
  );
  assert.deepEqual(held(), [false, false, false], '首卡已写入后中止仍须整批回滚');
  assert.deepEqual(tags(), []);
  assert.equal(logs(), beforeLogs);

  let commitChecks = 0;
  assert.throws(
    () => study.setHoldBatch(ids, true, undefined, committing => {
      if (committing === true) { commitChecks++; throw Error('hold-commit-cancel'); }
    }),
    /hold-commit-cancel/,
  );
  assert.equal(commitChecks, 1);
  assert.deepEqual(held(), [false, false, false], '提交前中止须整批回滚');

  const group = study.setHoldBatch(ids, true);
  assert.ok(group);
  assert.deepEqual(held(), [true, true, true]);
  assert.equal(tags().length, 3);
  study.setHoldBatch(ids, false);
  assert.deepEqual(held(), [false, false, false]);
});
