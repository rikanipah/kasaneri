// 依据 md/对齐/00-总则与术语.md 第 0.1 节第 9 项与 01-数据.md 回收站删除规则：
// 批量删除在删除部分后或提交前检查抛错时整批回滚，父子卡、回收站登记与磁盘快照均无残留，
// 回收站目录已有外部文件保持原样，重试可完整删除并写入快照。仅使用临时资料库与 FSRS-6 基线。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Repository } = require('../dist/storage-test.cjs');

test('批量删除在部分删除后与提交前抛错均整批回滚，外部文件不变且重试成功', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kn-trash-batch-cancel-'));
  const repo = new Repository(join(dir, 'library'), join(dir, 'trash'));
  try {
    const externalName = 'external-keep.md';
    const externalContent = '回收站目录已有外部文件\n';
    writeFileSync(join(repo.trashDir, externalName), externalContent);

    const rootA = repo.create({ kind: 'folder', title: '父文件夹甲' }).node;
    const childA = repo.create({ parentId: rootA.id, kind: 'topic', title: '甲子卡' }).node;
    const grandA = repo.create({ parentId: childA.id, kind: 'cloze', title: '甲孙卡' }).node;
    repo.save({ id: grandA.id, revision: 0, content: '甲问题', answer: '甲答案' });
    const rootB = repo.create({ kind: 'folder', title: '父文件夹乙' }).node;
    const childB = repo.create({ parentId: rootB.id, kind: 'topic', title: '乙子卡' }).node;
    const grandB = repo.create({ parentId: childB.id, kind: 'cloze', title: '乙孙卡' }).node;
    repo.save({ id: grandB.id, revision: 0, content: '乙问题', answer: '乙答案' });

    const roots = [rootA.id, rootB.id];
    const allIds = [rootA.id, childA.id, grandA.id, rootB.id, childB.id, grandB.id];
    const snapshot = () =>
      Object.fromEntries(
        ['nodes', 'trash', 'review_cards', 'reading_state'].map(table => [
          table,
          repo
            .query(`SELECT * FROM ${table}`)
            .all()
            .map(row => JSON.stringify(row))
            .sort(),
        ]),
      );
    const baseline = snapshot();

    const assertRolledBack = () => {
      assert.deepEqual(snapshot(), baseline, '回滚后父子卡与回收站登记须保持原状');
      for (const id of allIds) {
        assert.ok(repo.getNode(id), `${id} 删除回滚后须仍可见`);
        assert.equal(repo.query('SELECT deleted_at FROM nodes WHERE id=?').get(id).deleted_at, null);
        assert.equal(repo.trashGet(id), undefined, `${id} 不得残留回收站登记`);
      }
      assert.equal(repo.trashList().length, 0, '回收站列表须无残留');
      assert.equal(repo.query('SELECT count(*) n FROM trash').get().n, 0, 'trash 表须无残留');
      assert.deepEqual(readdirSync(repo.trashDir), [externalName], '不得残留本次磁盘快照');
      assert.equal(readFileSync(join(repo.trashDir, externalName), 'utf8'), externalContent, '已有外部文件须保持原样');
    };

    let sawPartial = false;
    assert.throws(
      () =>
        repo.removeBatch(roots, 'branch', committing => {
          if (committing === true) return;
          const deleted = allIds.filter(id => repo.getNode(id) === null);
          if (deleted.length > 0 && deleted.length < allIds.length) {
            sawPartial = true;
            assert.ok(repo.trashGet(deleted[0]), '删除一部分后回调须能看到部分回收站登记');
            throw new Error('trash-batch-cancel-after-part');
          }
        }),
      /trash-batch-cancel-after-part/,
    );
    assert.equal(sawPartial, true, '回调须在删除一部分后触发');
    assertRolledBack();

    let sawCommit = false;
    assert.throws(
      () =>
        repo.removeBatch(roots, 'branch', committing => {
          if (committing !== true) return;
          sawCommit = true;
          assert.ok(
            allIds.every(id => repo.getNode(id) === null),
            '提交前回调须能看到整批已软删除',
          );
          assert.ok(
            allIds.every(id => repo.trashGet(id)),
            '提交前回调须能看到整批回收站登记',
          );
          throw new Error('trash-batch-cancel-before-commit');
        }),
      /trash-batch-cancel-before-commit/,
    );
    assert.equal(sawCommit, true, '提交前须以 committing===true 调用同步回调');
    assertRolledBack();

    let commitChecks = 0;
    const removed = repo.removeBatch(roots, 'branch', committing => {
      if (committing === true) commitChecks += 1;
    });
    assert.ok(commitChecks >= 1, '重试成功前须以 committing===true 调用同步回调');
    assert.equal(removed.length, 2);

    for (const id of allIds) {
      assert.equal(repo.getNode(id), null, `${id} 重试后须移入回收站`);
      assert.ok(repo.trashGet(id), `${id} 须登记回收站`);
    }
    assert.equal(repo.trashList().length, allIds.length);
    assert.equal(repo.query('SELECT count(*) n FROM trash').get().n, allIds.length);
    const files = readdirSync(repo.trashDir);
    assert.equal(files.length, allIds.length + 1, '重试后须为每张卡片写出一份回收站快照');
    for (const id of allIds) {
      assert.ok(
        files.some(name => name.endsWith('-' + encodeURIComponent(id) + '.md') || name.endsWith('-' + id + '.md')),
        `${id} 须有磁盘回收站快照`,
      );
    }
    assert.equal(files.includes(externalName), true);
    assert.equal(readFileSync(join(repo.trashDir, externalName), 'utf8'), externalContent, '外部文件须保持原样');
  } finally {
    repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
