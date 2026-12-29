const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const { Worker } = require('node:worker_threads');
const {
  DatabaseClient,
  Repository,
  exportLibraryPackage,
  extractLibraryPackage,
  exportSelectedCardsToDirectory: stage,
  mergeLibraryIntoRepository: merge,
  removeExportedNodes: remove,
} = require('../dist/storage-test.cjs');

function fixture(t) {
  const temp = realpathSync(tmpdir());
  const root = mkdtempSync(join(temp, 'kn-export-branch-'));
  const repos = [];
  const open = dir => {
    const db = new Repository(dir, join(root, 'trash'));
    repos.push(db);
    return db;
  };
  t.after(() => {
    for (const repo of repos) if (repo.db.isOpen) repo.close();
    const path = realpathSync(root);
    assert.equal(dirname(path), temp);
    assert.ok(basename(path).startsWith('kn-export-branch-'));
    rmSync(path, { recursive: true, force: true });
  });
  const db = open(join(root, 'src'));
  function add(parentId, title, kind = 'topic', content = title) {
    return db.create({
      parentId,
      kind,
      title,
      content: kind === 'folder' ? '' : content,
      answer: kind === 'cloze' ? 'answer' : '',
    }).node.id;
  }
  const folder = (title, parent = null) => add(parent, title, 'folder');
  const stageDir = join(root, 'stage');
  return { root, db, add, folder, open, stageDir };
}

function asset(db) {
  const bytes = Buffer.from('nested-content-attachment');
  const id = createHash('sha256').update(bytes).digest('hex');
  const relativePath = id.slice(0, 2) + '/' + id + '.png';
  const file = join(db.dataDir, 'assets', relativePath);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, bytes);
  db.registerAsset({ id, relativePath, filename: 'nested.png', mime: 'image/png', size: bytes.length });
  return { id, bytes, relativePath, content: 'nested ![[asset:' + id + ']]' };
}

function check(db) {
  assert.deepEqual(db.query('PRAGMA foreign_key_check').all(), []);
  assert.equal(
    db
      .query(
        "SELECT count(*) AS n FROM nodes n LEFT JOIN nodes p ON n.parent_id=p.id WHERE n.deleted_at IS NULL AND n.kind!='folder' AND (p.id IS NULL OR p.deleted_at IS NOT NULL OR n.folder_id IS NOT CASE WHEN p.kind='folder' THEN p.id ELSE p.folder_id END)",
      )
      .get().n,
    0,
  );
}

function equalIds(actual, expected) {
  assert.deepEqual([...actual].sort(), [...expected].sort());
}

test('文件夹复制导出包含卡片的完整后代与原目录，包内附件可读，未选兄弟不混入', async t => {
  const { db, add, folder, stageDir, root, open } = fixture(t);
  const g = folder('G'),
    f = folder('F', g),
    a = add(f, 'A'),
    b = add(a, 'B', 'material'),
    image = asset(db);
  const c = add(b, 'C', 'cloze', image.content);
  const sibling = add(g, 'outside');
  db.query('UPDATE nodes SET source_id=? WHERE id=?').run(b, c);
  db.query('INSERT OR IGNORE INTO node_assets(node_id,asset_id) VALUES(?,?)').run(c, image.id);
  db.query("INSERT INTO node_tags(node_id,tag) VALUES(?,'nested')").run(c);
  const report = stage(db, [f], stageDir);
  equalIds(report.exportedCardIds, [a, b, c]);
  equalIds(report.removableFolderIds, [f]);
  assert.equal(report.assets, 1);
  assert.equal(report.folders, 2);
  const output = join(root, 'nested.kn');
  await exportLibraryPackage(stageDir, 'nested', output);
  const extracted = await extractLibraryPackage(output);
  try {
    const target = open(extracted.libraryDir);
    try {
      for (const [id, parent] of [
        [f, g],
        [a, f],
        [b, a],
        [c, b],
      ])
        assert.equal(target.getNode(id).parentId, parent);
      assert.equal(target.getNode(c).folderId, f);
      assert.equal(target.getNode(c).sourceId, b);
      assert.equal(target.query('SELECT tag FROM node_tags WHERE node_id=?').get(c).tag, 'nested');
      assert.equal(target.query('SELECT asset_id FROM node_assets WHERE node_id=?').get(c).asset_id, image.id);
      assert.deepEqual(readFileSync(join(target.dataDir, 'assets', image.relativePath)), image.bytes);
      assert.ok(!target.getNode(sibling));
      check(target);
    } finally {
      target.close();
    }
  } finally {
    await extracted.cleanup();
  }
  assert.ok(db.getNode(sibling));
  assert.equal(db.getNode(c).parentId, b);
  assert.deepEqual(readFileSync(join(db.dataDir, 'assets', image.relativePath)), image.bytes);
  check(db);
});

test('直选中间卡片带出后代，重叠选择与重复 ID 去重；合并后仅移除本支', t => {
  const { db, add, folder, stageDir, open, root } = fixture(t);
  const g = folder('G'),
    f = folder('F', g),
    a = add(f, 'A'),
    b = add(a, 'B', 'material'),
    c = add(b, 'C', 'cloze'),
    other = add(a, 'Other');
  const report = stage(db, [c, b, b, c], stageDir);
  equalIds(report.exportedCardIds, [b, c]);
  assert.deepEqual(report.removableFolderIds, []);
  const target = open(join(root, 'target'));
  assert.equal(merge(target, stageDir, 'nested').cards, 2);
  const tree = target
    .query(
      "SELECT n.title AS title,p.title AS parent FROM nodes n JOIN nodes p ON n.parent_id=p.id WHERE n.title IN ('F','B','C') ORDER BY n.title",
    )
    .all();
  assert.deepEqual(
    tree.map(r => [r.title, r.parent]),
    [
      ['B', 'F'],
      ['C', 'B'],
      ['F', 'G'],
    ],
  );
  assert.equal(remove(db, report.exportedCardIds, report.removableFolderIds).removed, 2);
  assert.equal(db.getNode(other).parentId, a);
  assert.equal(db.getNode(a).parentId, f);
  assert.ok(!db.getNode(b, true) && !db.getNode(c, true));
  check(target);
  check(db);
});

test('移除文件夹保留未导出的多级归档，失败回滚后可重试，回收站可恢复', t => {
  const { db, add, folder, stageDir, open } = fixture(t);
  const g = folder('G'),
    f = folder('F', g),
    a = add(f, 'A'),
    b = add(a, 'B'),
    c = add(b, 'C');
  const x = add(a, 'X'),
    image = asset(db),
    y = add(x, 'Y', 'material', image.content),
    z = add(y, 'Z');
  db.query('INSERT OR IGNORE INTO node_assets(node_id,asset_id) VALUES(?,?)').run(y, image.id);
  db.remove(x);
  assert.throws(() => stage(db, [x, 'missing', ' '], stageDir));
  assert.throws(
    () => stage(db, [f, x], stageDir + '-stale'),
    /原卡片未删除|original cards were not removed|No originals were removed/i,
  );
  const report = stage(db, [b, f, c, a, f], stageDir);
  equalIds(report.exportedCardIds, [a, b, c]);
  equalIds(report.removableFolderIds, [f]);
  const target = open(stageDir);
  assert.ok(!target.getNode(x, true) && !target.getNode(y, true));
  assert.equal(report.assets, 0);
  db.db.exec(
    "CREATE TEMP TRIGGER stop_move BEFORE DELETE ON nodes WHEN OLD.title='F' BEGIN SELECT RAISE(ABORT,'stop-move'); END",
  );
  assert.throws(() => remove(db, report.exportedCardIds, report.removableFolderIds), /stop-move/);
  assert.equal(db.getNode(c).parentId, b);
  assert.equal(db.getNode(x, true).parentId, a);
  assert.equal(db.getNode(z, true).folderId, f);
  check(db);
  db.db.exec('DROP TRIGGER stop_move');
  assert.equal(remove(db, report.exportedCardIds, report.removableFolderIds).removed, 3);
  assert.ok(!db.getNode(f, true) && !db.getNode(x));
  assert.equal(db.getNode(x, true).parentId, g);
  for (const id of [x, y, z]) {
    assert.ok(db.trashGet(id));
    assert.equal(db.getNode(id, true).folderId, g);
  }
  check(db);
  check(target);
  db.trashRestore(x);
  assert.equal(db.getNode(y).parentId, x);
  assert.equal(db.getNode(z).parentId, y);
  assert.deepEqual(readFileSync(join(db.dataDir, 'assets', image.relativePath)), image.bytes);
  check(db);
});

test('默认目录只作为容器，显式选择与其下的卡片均可导出，源端不删默认目录', t => {
  const { db, add, root, stageDir, open } = fixture(t);
  const f = db.ensureDefaultFolder(),
    a = add(f, 'A'),
    b = add(a, 'B');
  const single = join(root, 'single');
  assert.equal(stage(db, [b], single).cards, 1);
  const partial = open(single);
  assert.equal(partial.getNode(b).parentId, f);
  check(partial);
  const report = stage(db, [f, b], stageDir);
  equalIds(report.exportedCardIds, [a, b]);
  assert.deepEqual(report.removableFolderIds, []);
  const target = open(stageDir);
  assert.equal(target.getNode(b).parentId, a);
  assert.equal(target.getNode(a).folderId, f);
  check(target);
  assert.equal(remove(db, report.exportedCardIds, report.removableFolderIds).removed, 2);
  assert.equal(db.getNode(f).kind, 'folder');
  check(db);
});

test('勾选空目录不带出同级卡片、不移除仅用于路径的祖先', t => {
  const { db, add, folder, stageDir, open } = fixture(t);
  const outer = folder('外层'),
    inner = folder('空', outer),
    sibling = add(outer, '同级');
  const report = stage(db, [inner, inner], stageDir);
  assert.equal(report.cards, 0);
  assert.equal(report.folders, 2);
  assert.deepEqual(report.removableFolderIds, [inner]);
  const target = open(stageDir);
  assert.equal(target.getNode(inner).parentId, outer);
  assert.ok(!target.getNode(sibling));
  check(target);
  assert.equal(remove(db, report.exportedCardIds, report.removableFolderIds).removed, 0);
  assert.ok(!db.getNode(inner, true));
  assert.equal(db.getNode(sibling).parentId, outer);
  check(db);
});

test('多层交叠的深链与宽树按唯一成员展开，移除时不递归比较深度', t => {
  const { db, folder, stageDir, open } = fixture(t);
  const f = folder('根'),
    depth = 2200,
    width = 300;
  const now = new Date().toISOString();
  const put = db.query(
    "INSERT INTO nodes(id,parent_id,folder_id,kind,title,content,position,created_at,updated_at) VALUES(?,?,?,'topic',?,'内容',?,?,?)",
  );
  db.transaction(() => {
    for (let i = 0; i < depth + width; i++)
      put.run('n' + i, i === 0 ? f : i < depth ? 'n' + (i - 1) : 'n0', f, '标题' + i, i, now, now);
  });
  const report = stage(db, ['n2199', 'n1100', 'n7', f, 'n0'], stageDir);
  assert.equal(report.cards, depth + width);
  assert.equal(new Set(report.exportedCardIds).size, depth + width);
  const target = open(stageDir);
  assert.equal(target.query("SELECT parent_id FROM nodes WHERE id='n2199'").get().parent_id, 'n2198');
  assert.equal(target.query("SELECT parent_id FROM nodes WHERE id='n2499'").get().parent_id, 'n0');
  check(target);
  assert.equal(remove(db, report.exportedCardIds, report.removableFolderIds).removed, depth + width);
  assert.equal(db.query("SELECT count(*) n FROM nodes WHERE kind!='folder'").get().n, 0);
  check(db);
});

test('桌面 Worker 按文件夹暂存和跨库合并完整子树', async t => {
  const { db, folder, add, root, open, stageDir } = fixture(t);
  const g = folder('G'),
    f = folder('F', g),
    a = add(f, 'A'),
    b = add(a, 'B'),
    c = add(b, 'C');
  const source = db.dataDir,
    target = join(root, 'target');
  db.close();
  open(target).close();
  const client = new DatabaseClient(
    new Worker(resolve('dist/worker.cjs'), {
      workerData: { libraryDir: source, trashDir: join(root, 'trash'), locale: 'zh-CN' },
    }),
    () => {},
  );
  try {
    await client.ready;
    const report = await client.request('exportCardsStage', {
      ids: [b, f, b],
      source: null,
      targetLibraryDir: stageDir,
    });
    equalIds(report.exportedCardIds, [a, b, c]);
    assert.deepEqual(report.removableFolderIds, [f]);
    const merged = await client.request('mergeIntoTargetLibrary', {
      sourceLibraryDir: stageDir,
      targetLibraryDir: target,
      libraryName: 'worker',
    });
    assert.equal(merged.cards, 3);
    const originals = open(source),
      imported = open(target);
    assert.equal(originals.getNode(c).parentId, b);
    const links = imported
      .query(
        "SELECT n.title AS title,p.title AS parent FROM nodes n JOIN nodes p ON n.parent_id=p.id WHERE n.kind!='folder' ORDER BY n.title",
      )
      .all();
    assert.deepEqual(
      links.map(r => [r.title, r.parent]),
      [
        ['A', 'F'],
        ['B', 'A'],
        ['C', 'B'],
      ],
    );
    check(originals);
    check(imported);
  } finally {
    await client.close();
  }
});

test('旧目录移到后来创建的父目录下，合库仍先建父目录并保持兄弟与卡片次序', t => {
  const { db, add, folder, stageDir, open, root } = fixture(t);
  const first = folder('先建的子目录');
  const second = folder('第二个子目录');
  const other = folder('同级目录');
  const outer = folder('后来创建的父目录');
  db.move(first, outer);
  db.move(second, outer);
  add(second, '最早的卡');
  add(first, '后建的卡');
  const report = stage(db, [second, other, outer, first], stageDir);
  assert.equal(report.folders, 4);
  const target = open(join(root, 'merged'));
  const result = merge(target, stageDir, 'tree');
  const children = id => target.query('SELECT id,title FROM nodes WHERE parent_id=? ORDER BY position,id').all(id);
  assert.deepEqual(
    children(result.folderId).map(row => row.title),
    ['同级目录', '后来创建的父目录'],
  );
  assert.deepEqual(
    children(children(result.folderId)[1].id).map(row => row.title),
    ['先建的子目录', '第二个子目录'],
  );
  assert.deepEqual(
    target
      .query("SELECT title FROM nodes WHERE kind!='folder' ORDER BY position,id")
      .all()
      .map(row => row.title),
    ['最早的卡', '后建的卡'],
  );
  check(target);
  check(db);
});

for (const edit of ['修改孙卡', '新增后代', '移出后代']) {
  test('整支移动在暂存后拒绝清理：' + edit, t => {
    const { db, add, folder, stageDir } = fixture(t);
    const f = folder('F'),
      outside = folder('Outside'),
      a = add(f, 'A'),
      b = add(a, 'B'),
      c = add(b, 'C');
    const report = stage(db, [f], stageDir);
    equalIds(report.exportedCardIds, [a, b, c]);
    let newId;
    if (edit === '修改孙卡') db.query("UPDATE nodes SET content='later edit' WHERE id=?").run(c);
    else if (edit === '新增后代') newId = add(c, 'D');
    else db.move(c, outside);
    assert.throws(
      () => remove(db, report.exportedCardIds, report.removableFolderIds),
      /原卡片未删除|original cards were not removed|No originals were removed/i,
    );
    for (const id of [f, a, b, c]) assert.ok(db.getNode(id));
    if (newId) assert.ok(db.getNode(newId));
    if (edit === '移出后代') assert.equal(db.getNode(c).parentId, outside);
    if (edit === '修改孙卡') assert.equal(db.getNode(c).content, 'later edit');
    check(db);
  });
}

test('整支跨库移动在目标已提交、源清理回滚后，重启重试只保留一份且保留父子关系', async t => {
  const { db, root, add, folder, open } = fixture(t);
  const f = folder('F'),
    g = folder('G');
  db.move(f, g);
  const a = add(f, 'A'),
    b = add(a, 'B'),
    c = add(b, 'C');
  const dir = db.dataDir,
    target = join(root, 'target');
  db.db.exec(
    "CREATE TRIGGER stop_after_merge BEFORE DELETE ON nodes WHEN OLD.title='F' BEGIN SELECT RAISE(ABORT,'stop-after-merge'); END",
  );
  db.close();
  const source = {
    id: 'from',
    sharedId: 'share-a',
    libraryDir: dir,
    destination: { id: 'to', sharedId: 'share-b', libraryDir: target },
  };
  async function move(round) {
    const stagePath = join(root, 'stage-' + round);
    const client = new DatabaseClient(
      new Worker(resolve('dist/worker.cjs'), {
        workerData: { libraryDir: dir, trashDir: join(root, 'trash'), locale: 'en' },
      }),
      () => {},
    );
    try {
      await client.ready;
      const report = await client.request('exportCardsStage', { ids: [a, f, a], source, targetLibraryDir: stagePath });
      equalIds(report.exportedCardIds, [a, b, c]);
      return await client.request('mergeIntoTargetLibrary', {
        sourceLibraryDir: stagePath,
        targetLibraryDir: target,
        libraryName: 'attempt',
        move: report.move,
      });
    } finally {
      await client.close();
    }
  }
  function verifyTarget() {
    const imported = open(target);
    try {
      const tree = imported
        .query(
          "SELECT n.title AS title,p.title AS parent FROM nodes n JOIN nodes p ON n.parent_id=p.id WHERE n.kind!='folder' ORDER BY n.title",
        )
        .all();
      assert.deepEqual(
        tree.map(row => [row.title, row.parent]),
        [
          ['A', 'F'],
          ['B', 'A'],
          ['C', 'B'],
        ],
      );
      check(imported);
    } finally {
      imported.close();
    }
  }
  await assert.rejects(move(1), /stop-after-merge/);
  verifyTarget();
  const retained = open(dir);
  assert.equal(retained.getNode(c).parentId, b);
  retained.db.exec('DROP TRIGGER stop_after_merge');
  retained.close();
  const finished = await move(2);
  assert.equal(finished.removed, 3);
  verifyTarget();
  const sourceAfter = open(dir);
  assert.ok(!sourceAfter.getNode(f, true) && !sourceAfter.getNode(c, true));
  assert.equal(sourceAfter.getNode(g).kind, 'folder');
  check(sourceAfter);
});

test('08-03 选取子树导出再合库：未选内容不带出，关系、高亮锚点与撤销历史均可追溯', async t => {
  const { CardRelations, StudyService } = require('../dist/storage-test.cjs');
  const { db, add, folder, stageDir, root, open } = fixture(t);
  const picked = folder('Picked');
  const outside = folder('Outside');
  const parentCard = add(picked, 'ParentMat', 'material', 'Alpha beta gamma delta');
  const childCard = db.create({
    parentId: parentCard,
    kind: 'cloze',
    title: 'ChildCloze',
    content: 'What is beta?',
    answer: 'beta',
  }).node.id;
  db.query('UPDATE nodes SET source_id=?, anchor=? WHERE id=?').run(
    parentCard,
    JSON.stringify({ quote: 'beta', prefix: 'Alpha ', suffix: ' gamma', start: 6 }),
    childCard,
  );
  const outsideCard = add(outside, 'OutsideCloze', 'cloze', 'Secret outside');

  // 建立关系、高亮锚点与可撤销的复习记录
  new CardRelations(db).addPrerequisite(parentCard, childCard);
  const srcStudy = await StudyService.create(db);
  for (const id of [childCard, outsideCard]) {
    srcStudy.register(id);
    srcStudy.setEnabled(id, true);
  }
  const s1 = srcStudy.start(picked, 'cards');
  assert.equal(s1.item.id, childCard);
  srcStudy.grade({ sessionId: s1.sessionId, token: s1.item.token, revision: s1.item.revision, rating: 3 });
  const s2 = srcStudy.start(outside, 'cards');
  assert.equal(s2.item.id, outsideCard);
  srcStudy.grade({ sessionId: s2.sessionId, token: s2.item.token, revision: s2.item.revision, rating: 3 });

  const report = stage(db, [picked], stageDir);
  equalIds(report.exportedCardIds, [parentCard, childCard]);
  const targetDir = join(root, 'target-0803');
  const target = open(targetDir);
  target.ensureDefaultFolder();
  merge(target, stageDir, 'PickedExport');

  const titles = target.query("SELECT id,title FROM nodes WHERE deleted_at IS NULL AND kind!='folder'").all();
  assert.deepEqual(
    titles.map(r => r.title).sort(),
    ['ChildCloze', 'ParentMat'],
    '未选子树卡片不得带出',
  );
  const mappedParent = titles.find(r => r.title === 'ParentMat').id;
  const mappedChild = titles.find(r => r.title === 'ChildCloze').id;
  const mappedChildNode = target.getNode(mappedChild);
  assert.equal(mappedChildNode.sourceId, mappedParent, '高亮摘录来源必须正确映射到目标父卡');
  assert.equal(mappedChildNode.anchor?.quote, 'beta', '高亮锚点内容必须保留');
  const deps = target.query("SELECT prerequisite_id,dependent_id,mode FROM card_dependency_overrides WHERE mode='require'").all();
  assert.equal(deps.length, 1);
  assert.equal(deps[0].dependent_id, mappedChild);
  assert.equal(deps[0].prerequisite_id, mappedParent);
  const revLogs = target.query('SELECT node_id FROM hist.review_log WHERE undone_at IS NULL').all();
  assert.deepEqual(revLogs.map(r => r.node_id), [mappedChild]);
  const ops = target.query("SELECT node_id,kind FROM hist.study_operations WHERE kind='fsrs'").all();
  assert.deepEqual(ops.map(r => r.node_id), [mappedChild]);
  check(target);
});
