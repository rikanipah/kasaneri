const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { Repository, CardRelations, writeDirectoryMove } = require('../dist/storage-test.cjs');

test('P2 待办树移走直属卡：仅被高亮锚定的那一张点对点转同向关联卡并改高亮，不级联子孙，且撤销完整还原', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kasaneri-p2-'));
  const repo = new Repository(dir);
  const relations = new CardRelations(repo);
  try {
    const folder1 = repo.create({ kind: 'folder', parentId: null, title: '源目录' }).node;
    const folder2 = repo.create({ kind: 'folder', parentId: null, title: '目标目录' }).node;
    const parentA = repo.create({ kind: 'topic', parentId: folder1.id, title: '主题A', content: '这是热力学第二定律的核心表述。' }).node;

    const childB = repo.create({
      kind: 'material',
      parentId: parentA.id,
      title: '提取B',
      content: '热力学第二定律',
    }).node;
    repo.setAnchor({ id: childB.id, from: 2, to: 9, sourceId: parentA.id, sourceRevision: parentA.revision, section: 'question' });
    const grandC = repo.create({
      kind: 'material',
      parentId: childB.id,
      title: '孙卡C',
      content: '热力学',
    }).node;
    repo.setAnchor({ id: grandC.id, from: 0, to: 3, sourceId: childB.id, sourceRevision: childB.revision, section: 'question' });
    const plainChildD = repo.create({
      kind: 'material',
      parentId: parentA.id,
      title: '无高亮直属D',
      content: '无锚点内容',
    }).node;

    assert.equal(repo.anchors(parentA.id).find(a => a.id === childB.id)?.anchor.highlight, 'extract');

    const movedB = writeDirectoryMove(repo, 'move', { id: childB.id, parentId: folder2.id });
    assert.equal(movedB.converted?.length, 1, '带高亮直属卡移走应产生 1 条转换快照');
    assert.equal(repo.getNode(childB.id).anchor, null, 'B 自身的直属 anchor 应已清空');
    assert.equal(repo.getNode(childB.id).sourceId, null, 'B 自身的 sourceId 应已清空');

    const anchorsAfter = repo.anchors(parentA.id);
    const bHighlight = anchorsAfter.find(a => a.id === childB.id)?.anchor;
    assert.equal(bHighlight?.highlight, 'related', 'A 正文里的高亮应同步转为 related');
    assert.equal(bHighlight?.quote, '热力学第二定律');

    const treeA = relations.tree(parentA.id, 'related');
    const rowBInA = treeA.rows.find(r => r.id === childB.id);
    assert.equal(rowBInA?.role, 'child', '在原父卡 A 视角下 B 应为关联子级');
    assert.equal(treeA.rows.some(r => r.id === grandC.id), false, '孙卡 C 不得级联转为 A 的关联卡');

    const treeB = relations.tree(childB.id, 'related');
    const rowAInB = treeB.rows.find(r => r.id === parentA.id);
    assert.equal(rowAInB?.role, 'parent', '在 B 视角下 A 应为关联父级');

    const movedD = writeDirectoryMove(repo, 'move', { id: plainChildD.id, parentId: folder2.id });
    assert.equal(movedD.converted, undefined, '无高亮直属卡移走不应转为关联卡');
    assert.equal(relations.tree(parentA.id, 'related').rows.some(r => r.id === plainChildD.id), false);

    writeDirectoryMove(repo, 'restoreMove', {
      id: childB.id,
      parentId: parentA.id,
      expectedParentId: folder2.id,
      converted: movedB.converted,
    });
    assert.equal(repo.getNode(childB.id).parentId, parentA.id);
    assert.equal(repo.anchors(parentA.id).find(a => a.id === childB.id)?.anchor.highlight, 'extract', '撤销后应恢复原 extract 高亮');
    assert.equal(relations.tree(parentA.id, 'related').rows.some(r => r.id === childB.id), false, '撤销后临时关联边应已移除');
  } finally {
    repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
