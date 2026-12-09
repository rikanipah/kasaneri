const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { Repository, StudyService, CardRelations } = require('../dist/storage-test.cjs');

test('P4 先修依赖与统计：空先修集与多先修集统计一致，且 CardDependencies.list 保持常数级查询', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kasaneri-p4-'));
  const repo = new Repository(dir);
  const study = await StudyService.create(repo);
  try {
    const folder = repo.create({ kind: 'folder', parentId: null, title: '数学' }).node;
    await study.hierarchyChanged();
    const target = repo.create({ kind: 'cloze', parentId: folder.id, title: '目标卡', content: 'Q', answer: 'A' }).node;
    study.register(target.id);
    study.setEnabled(target.id, true);
    const prereqs = [];
    for (let i = 0; i < 6; i++) {
      const card = repo.create({ kind: 'cloze', parentId: folder.id, title: `先修${i}`, content: `Q${i}`, answer: `A${i}` }).node;
      study.register(card.id);
      study.setEnabled(card.id, true);
      prereqs.push(card);
    }

    const beforeCounts = study.folderCounts();
    assert.equal(beforeCounts[folder.id].new, 7);

    for (const prereq of prereqs) {
      study.setPrerequisite({ id: target.id, prerequisiteId: prereq.id, mode: 'require' });
    }
    const afterCounts = study.folderCounts();
    assert.equal(afterCounts[folder.id].new, 6, '目标卡被先修锁住后可出新卡应减 1');

    let queryCount = 0;
    const origQuery = repo.query.bind(repo);
    repo.query = sql => {
      queryCount++;
      return origQuery(sql);
    };
    const state = study.prerequisites(target.id);
    repo.query = origQuery;
    assert.equal(state.blocked, true);
    assert.equal(state.cards.length, 6);
    assert.ok(queryCount <= 4, `6 张先修卡的 prerequisites() 查询次数应为常数级，实际 ${queryCount}`);
  } finally {
    repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P5 关联树 CardRelations.tree：复杂多层关系图在常数级 SQL 查询内返回完整快照', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kasaneri-p5-'));
  const repo = new Repository(dir);
  const relations = new CardRelations(repo);
  try {
    const folder = repo.create({ kind: 'folder', parentId: null, title: '体系' }).node;
    const root = repo.create({ kind: 'cloze', parentId: folder.id, title: '根节点', content: 'r', answer: 'a' }).node;
    const mid = repo.create({ kind: 'cloze', parentId: folder.id, title: '中层节点', content: 'm', answer: 'a' }).node;
    const sib = repo.create({ kind: 'cloze', parentId: folder.id, title: '同级节点', content: 's', answer: 'a' }).node;
    const rel = repo.create({ kind: 'cloze', parentId: folder.id, title: '外部关联', content: 'x', answer: 'a' }).node;
    const relChild = repo.create({ kind: 'cloze', parentId: folder.id, title: '外部关联子节点', content: 'xc', answer: 'a' }).node;

    relations.addMemoryChild(root.id, mid.id);
    relations.addMemoryChild(root.id, sib.id);
    relations.addRelated(mid.id, rel.id);
    relations.addMemoryChild(rel.id, relChild.id);

    const leaves = [];
    for (let i = 0; i < 15; i++) {
      const leaf = repo.create({ kind: 'cloze', parentId: folder.id, title: `子叶${String(i).padStart(2, '0')}`, content: `l${i}`, answer: 'a' }).node;
      relations.addMemoryChild(mid.id, leaf.id);
      leaves.push(leaf);
    }

    let queryCount = 0;
    const origQuery = repo.query.bind(repo);
    repo.query = sql => {
      queryCount++;
      return origQuery(sql);
    };
    const snapshot = relations.tree(mid.id);
    repo.query = origQuery;

    assert.equal(snapshot.roots[0], root.id);
    assert.ok(snapshot.rows.some(r => r.id === root.id && r.role === 'parent'));
    assert.ok(snapshot.rows.some(r => r.id === mid.id && r.role === 'current'));
    assert.ok(snapshot.rows.some(r => r.id === sib.id && r.role === 'sibling'));
    assert.ok(snapshot.rows.some(r => r.id === rel.id && r.role === 'related' && r.arrow));
    assert.equal(snapshot.rows.filter(r => r.role === 'child').length, 15);
    const relCard = snapshot.cards.find(c => c.id === rel.id);
    assert.deepEqual(relCard?.children, [relChild.id], '外部关联节点的子级列表应通过批量查询补齐');
    assert.ok(queryCount <= 7, `20+ 节点关联树 tree() 查询次数应为常数级，实际 ${queryCount}`);
  } finally {
    repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
