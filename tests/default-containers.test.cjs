const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { Worker } = require('node:worker_threads');
const path = require('node:path');
const { Repository, StudyService, DatabaseClient, openLibraryV48 } = require('../dist/storage-test.cjs');

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}
function cleanup(t, dir, close) {
  t.after(() => {
    close();
    rmSync(dir, { recursive: true, force: true });
  });
}

function add(db, parentId, kind, title, extra = {}) {
  return db.create({ kind, parentId, title, content: kind === 'folder' ? undefined : '正文', answer: kind === 'cloze' ? '答案' : '', ...extra }).node;
}

test('三区默认容器固定开启：设置不能关闭，旧库关闭标记不隐藏默认容器也不拦截兜底归属', async t => {
  const dir = tempDir('kn-default-fixed-');
  const repository = new Repository(dir);
  cleanup(t, dir, () => repository.close());
  const now = Date.UTC(2026, 7, 1, 10, 0, 0);
  const service = await StudyService.create(repository, () => now);
  const baseCfg = service.config();
  const saved = await service.saveConfig({
    settings: { ...baseCfg.settings, defaultTodoEnabled: false, defaultReviewEnabled: false, defaultSystemEnabled: false },
    shortcuts: baseCfg.shortcuts,
  });
  assert.equal(saved.settings.defaultTodoEnabled, true);
  assert.equal(saved.settings.defaultReviewEnabled, true);
  assert.equal(saved.settings.defaultSystemEnabled, true);

  // 旧库遗留的 false 标记不再隐藏默认容器，也不阻止卡片兜底归属。
  repository.ensureDefaultFolder();
  repository.setSetting('studySettings', { ...baseCfg.settings, defaultTodoEnabled: false, defaultReviewEnabled: false, defaultSystemEnabled: false });
  assert.equal(repository.folders().some(f => f.id === 'folder:unfiled'), true);
  assert.equal(repository.children({ parentId: null }).items.some(f => f.id === 'folder:unfiled'), true);
  assert.equal(repository.zones.listContainers('review').some(d => d.id === 'review-deck:default'), true);
  assert.equal(repository.zones.listContainers('system').some(d => d.id === 'system-folder:default'), true);
  const topic = add(repository, 'folder:unfiled', 'topic', '兜底主题');
  const cloze = add(repository, topic.id, 'cloze', '兜底检测卡');
  const material = add(repository, topic.id, 'material', '兜底提取卡');
  service.register(cloze.id);
  service.register(material.id);
  assert.equal(repository.zones.path('review', cloze.id).at(-1).parentId, 'review-deck:default');
  assert.equal(repository.zones.path('system', material.id).at(-1).parentId, 'system-folder:default');
});

test('三区默认容器不可改名、移动或删除，快捷键与多选入口同样被仓储拦截', async t => {
  const dir = tempDir('kn-default-protect-');
  const repository = new Repository(dir);
  cleanup(t, dir, () => repository.close());
  const service = await StudyService.create(repository);
  const defaultTodo = repository.ensureDefaultFolder();
  const customTodo = repository.create({ kind: 'folder', title: '自建待办' }).node;
  const review = repository.zones.createContainer('review', '自建牌组', null);
  const system = repository.zones.createContainer('system', '自建体系', null);
  const cloze = add(repository, defaultTodo, 'cloze', '检测卡');
  const material = add(repository, defaultTodo, 'material', '提取卡');
  service.register(cloze.id, review);
  service.register(material.id, system);
  await service.hierarchyChanged();
  assert.equal(repository.getNode(defaultTodo).title, '默认');
  assert.throws(() => repository.rename(defaultTodo, '改名'), /默认文件夹不能重命名/);
  assert.throws(() => repository.move(defaultTodo, customTodo.id), /默认文件夹不能移动/);
  assert.throws(() => repository.placeSiblings(null, [defaultTodo], customTodo.id, false), /默认文件夹不能移动/);
  assert.throws(() => repository.remove(defaultTodo), /默认文件夹不能删除/);
  assert.throws(() => repository.remove(defaultTodo, 'single'), /默认文件夹不能删除/);
  assert.throws(() => repository.removeBatch([defaultTodo]), /默认文件夹不能删除/);
  for (const [zone, id] of [['review', 'review-deck:default'], ['system', 'system-folder:default']]) {
    const before = repository.zones.path(zone, id)[0].title;
    assert.throws(() => repository.zones.renameContainer(zone, id, '改名'), /默认容器不能重命名/);
    assert.throws(() => repository.zones.moveContainer(zone, id, review), /默认容器不能移动或删除/);
    assert.throws(() => repository.zones.removeContainer(zone, id), /默认容器不能移动或删除/);
    assert.equal(repository.zones.path(zone, id)[0].title, before);
    assert.equal(repository.zones.listContainers(zone)[0].id, id);
  }
  assert.equal(repository.getNode(defaultTodo).parentId, null);
  assert.equal(repository.getNode(defaultTodo).position, -999999);
  assert.equal(repository.getNode(defaultTodo).title, '默认');
  assert.ok(repository.getNode(cloze.id));
  assert.ok(repository.getNode(material.id));
});

test('清空默认文件夹保留默认与日记恢复三个空壳：三者内容同批进垃圾桶并按原层级恢复', t => {
  const dir = tempDir('kn-default-clear-');
  const db = new Repository(dir);
  cleanup(t, dir, () => db.close());
  const home = db.ensureDefaultFolder();
  const diary = add(db, home, 'folder', '日记');
  const restore = add(db, home, 'folder', '恢复');
  const direct = add(db, home, 'topic', '默认直属卡');
  const plain = add(db, home, 'folder', '普通子文件夹');
  const child = add(db, plain.id, 'topic', '普通子卡');
  const grandchild = add(db, child.id, 'cloze', '普通孙卡');
  const diaryCard = add(db, diary.id, 'topic', '日记卡');
  const diarySub = add(db, diary.id, 'folder', '日记子文件夹');
  const diarySubCard = add(db, diarySub.id, 'topic', '日记子卡');
  const restoreCard = add(db, restore.id, 'topic', '恢复卡');
  const clearedIds = [direct.id, plain.id, child.id, grandchild.id, diaryCard.id, diarySub.id, diarySubCard.id, restoreCard.id];

  const result = db.clearFolder(home);
  assert.equal(result.cleared, clearedIds.length);
  assert.equal(db.getNode(home).title, '默认');
  assert.deepEqual(db.children({ parentId: home }).items.map(item => item.title).sort(), ['恢复', '日记']);
  assert.deepEqual(db.children({ parentId: diary.id }).items, []);
  assert.deepEqual(db.children({ parentId: restore.id }).items, []);
  for (const id of clearedIds) assert.equal(db.getNode(id), null, '三者内容一起进垃圾桶');
  assert.equal(db.query('SELECT parent_id FROM nodes WHERE id=?').get(grandchild.id).parent_id, child.id);
  assert.equal(db.query('SELECT parent_id FROM nodes WHERE id=?').get(diarySubCard.id).parent_id, diarySub.id);
  const stamp = db.trashGet(home).deletedAt;
  const batch = db.query('SELECT node_id,parent_id,deleted_at FROM trash WHERE parent_id=? AND restored_at IS NULL').all(home);
  assert.equal(batch.length, clearedIds.length, '全部内容记在同一批次');
  assert.ok(batch.every(row => row.deleted_at === stamp));

  db.trashRestore(home);
  assert.equal(db.getNode(direct.id).parentId, home);
  assert.equal(db.getNode(plain.id).parentId, home);
  assert.equal(db.getNode(child.id).parentId, plain.id);
  assert.equal(db.getNode(grandchild.id).parentId, child.id);
  assert.equal(db.getNode(diaryCard.id).parentId, diary.id);
  assert.equal(db.getNode(diarySub.id).parentId, diary.id);
  assert.equal(db.getNode(diarySubCard.id).parentId, diarySub.id);
  assert.equal(db.getNode(restoreCard.id).parentId, restore.id);
  assert.equal(db.getNode(diary.id).parentId, home);
  assert.equal(db.getNode(restore.id).parentId, home);
  assert.equal(db.trashList().length, 0);
  assert.deepEqual(db.query('PRAGMA foreign_key_check').all(), []);
});

test('单独清空日记或恢复只影响自身内容；空文件夹清空不产生伪批次', t => {
  const dir = tempDir('kn-attached-clear-');
  const db = new Repository(dir);
  cleanup(t, dir, () => db.close());
  const home = db.ensureDefaultFolder();
  const diary = add(db, home, 'folder', '日记');
  const restore = add(db, home, 'folder', '恢复');
  const direct = add(db, home, 'topic', '默认直属卡');
  const diaryCard = add(db, diary.id, 'topic', '日记卡');
  const diarySub = add(db, diary.id, 'folder', '日记子文件夹');
  const diarySubCard = add(db, diarySub.id, 'topic', '日记子卡');
  const restoreCard = add(db, restore.id, 'topic', '恢复卡');

  assert.throws(() => db.remove(diary.id), /不能删除，请使用「清空」/);
  assert.throws(() => db.remove(restore.id, 'single'), /不能删除，请使用「清空」/);
  const result = db.clearFolder(diary.id);
  assert.equal(result.cleared, 3);
  assert.ok(db.getNode(diary.id), '日记文件夹本体保留');
  assert.equal(db.getNode(restore.id).parentId, home);
  assert.ok(db.getNode(restoreCard.id), '恢复内容不受影响');
  assert.ok(db.getNode(direct.id), '默认直属卡不受影响');
  for (const id of [diaryCard.id, diarySub.id, diarySubCard.id]) assert.equal(db.getNode(id), null);
  assert.equal(Number(db.query('SELECT count(*) n FROM trash WHERE parent_id=? AND restored_at IS NULL').get(diary.id).n), 3);
  assert.equal(db.trashGet(restore.id), undefined);
  db.trashRestore(diary.id);
  assert.equal(db.getNode(diaryCard.id).parentId, diary.id);
  assert.equal(db.getNode(diarySubCard.id).parentId, diarySub.id);
  assert.equal(db.trashList().length, 0);

  const empty = new Repository(join(dir, 'empty'));
  try {
    const emptyHome = empty.ensureDefaultFolder();
    assert.deepEqual(empty.clearFolder(emptyHome), { cleared: 0, deletedAt: null });
    assert.equal(empty.trashGet(emptyHome), undefined);
    assert.equal(empty.trashList().length, 0);
    const emptyDiary = empty.children({ parentId: emptyHome }).items.find(item => item.title === '日记');
    assert.deepEqual(empty.clearFolder(emptyDiary.id), { cleared: 0, deletedAt: null });
    assert.equal(empty.trashGet(emptyDiary.id), undefined);
  } finally {
    empty.close();
  }
});

test('连续清空同一文件夹按批次区分：撤销最近一次只恢复本批，之前批次仍可单独恢复', t => {
  const dir = tempDir('kn-clear-batches-');
  const db = new Repository(dir);
  cleanup(t, dir, () => db.close());
  const home = db.ensureDefaultFolder();
  const first = add(db, home, 'topic', '第一批');
  const r1 = db.clearFolder(home);
  assert.equal(r1.cleared, 1);
  assert.ok(r1.deletedAt);
  const second = add(db, home, 'topic', '第二批');
  const r2 = db.clearFolder(home);
  assert.equal(r2.cleared, 1);
  assert.ok(r2.deletedAt > r1.deletedAt);
  db.trashRestore(home, { deletedAt: r2.deletedAt, verify() {}, batchOnly: true });
  assert.equal(db.getNode(second.id).parentId, home);
  assert.equal(db.getNode(first.id), null, '撤销最近一次不得恢复之前批次');
  assert.equal(db.trashList().length, 1);
  db.trashRestore(home, { deletedAt: r1.deletedAt, verify() {}, batchOnly: true });
  assert.equal(db.getNode(first.id).parentId, home);
  assert.equal(db.trashList().length, 0);
});

test('失去原位置的卡片恢复到默认文件夹下的恢复；日记忽略旧路径设置固定落在默认文件夹下的日记', async t => {
  const dir = tempDir('kn-attached-fallback-');
  const libraryDir = join(dir, 'db');
  const { repository: initDb } = await openLibraryV48(libraryDir, join(dir, 'backup'), Date.now());
  initDb.close();
  const client = new DatabaseClient(
    new Worker(path.resolve(__dirname, '../dist/worker.cjs'), {
      workerData: { libraryDir, expectedSchema: 48, locale: 'zh-CN' },
    }),
    () => {},
  );
  t.after(async () => {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await client.ready;
  const request = (action, payload) => client.request(action, payload);
  const defaultFolder = await request('get', { id: 'folder:unfiled' });
  assert.equal(defaultFolder.title, '默认');

  // 默认文件夹改名、移动、删除与默认牌组改名均被 Worker 拒绝。
  const target = (await request('create', { kind: 'folder', parentId: null, title: '目标文件夹' })).node;
  await assert.rejects(request('rename', { id: 'folder:unfiled', title: '新名字' }), /默认文件夹不能重命名/);
  await assert.rejects(request('move', { id: 'folder:unfiled', parentId: target.id }), /默认文件夹不能移动/);
  await assert.rejects(request('remove', { id: 'folder:unfiled' }), /默认文件夹不能删除/);
  await assert.rejects(
    request('zoneRenameContainer', { zone: 'review', id: 'review-deck:default', title: '新名字' }),
    /默认容器不能重命名/,
  );
  await assert.rejects(
    request('zoneRenameContainer', { zone: 'system', id: 'system-folder:default', title: '新名字' }),
    /默认容器不能重命名/,
  );

  // 原父文件夹已删除的卡片恢复时进入「默认文件夹 → 恢复」。
  const holder = (await request('create', { kind: 'folder', parentId: null, title: '临时文件夹' })).node;
  const orphan = (await request('create', { kind: 'topic', parentId: holder.id, title: '待恢复卡' })).node;
  await request('remove', { id: holder.id });
  const restored = await request('trashRestore', { id: orphan.id });
  const restoreFolder = await request('get', { id: restored.parentId });
  assert.equal(restoreFolder.title, '恢复');
  assert.equal(restoreFolder.parentId, 'folder:unfiled');
  assert.equal((await request('get', { id: orphan.id })).parentId, restoreFolder.id);

  // 旧库遗留的日记路径设置不再生效：日记固定新建在默认文件夹下的「日记」。
  const custom = (await request('create', { kind: 'folder', parentId: null, title: '自定义日记位置' })).node;
  await request('settingSet', { key: 'diaryFolder', value: { folderId: custom.id } });
  const first = await request('openDiary');
  assert.equal(first.created, true);
  assert.equal(first.folderCreated, true);
  const diaryFolder = await request('get', { id: first.node.parentId });
  assert.equal(diaryFolder.title, '日记');
  assert.equal(diaryFolder.parentId, 'folder:unfiled');
  const second = await request('openDiary');
  assert.equal(second.created, false);
  assert.equal(second.node.id, first.node.id);
  assert.equal((await request('children', { parentId: custom.id })).items.length, 0);

  // Worker 清空默认文件夹：保留三个空壳，日记卡同批进垃圾桶，可整体撤销。
  const cleared = await request('clearFolder', { id: 'folder:unfiled' });
  assert.equal(cleared.cleared >= 1, true);
  assert.equal(typeof cleared.deletedAt, 'number');
  const shells = (await request('children', { parentId: 'folder:unfiled' })).items;
  assert.deepEqual(shells.map(item => item.title).sort(), ['恢复', '日记']);
  assert.equal(await request('get', { id: first.node.id }), null);
  await request('trashRestore', { id: 'folder:unfiled', batchStamp: cleared.deletedAt });
  assert.equal((await request('get', { id: first.node.id })).parentId, diaryFolder.id);

  const earlier = (await request('create', { kind: 'topic', parentId: 'folder:unfiled', title: '较早批次' })).node;
  const c1 = await request('clearFolder', { id: 'folder:unfiled' });
  const later = (await request('create', { kind: 'topic', parentId: 'folder:unfiled', title: '较新批次' })).node;
  const c2 = await request('clearFolder', { id: 'folder:unfiled' });
  assert.ok(c2.deletedAt > c1.deletedAt);
  await request('trashRestore', { id: 'folder:unfiled', batchStamp: c2.deletedAt });
  assert.ok(await request('get', { id: later.id }));
  assert.equal(await request('get', { id: earlier.id }), null);
  await request('trashRestore', { id: 'folder:unfiled', batchStamp: c1.deletedAt });
  assert.ok(await request('get', { id: earlier.id }));
});

test('清空写入显式批次标识：列表返回 batchRootId/batchStamp，同毫秒同父普通删除不误认成清空', t => {
  const dir = tempDir('kn-clear-marker-');
  const db = new Repository(dir);
  cleanup(t, dir, () => db.close());
  const home = db.ensureDefaultFolder();
  const diary = add(db, home, 'folder', '日记');
  const a = add(db, home, 'topic', '清空卡');
  const sub = add(db, a.id, 'topic', '清空子卡');
  const realNow = Date.now;
  const fixed = realNow() + 60000;
  Date.now = () => fixed;
  try {
    const cleared = db.clearFolder(home);
    assert.equal(cleared.cleared, 2);
    assert.equal(cleared.deletedAt, fixed);
    for (const id of [a.id, sub.id, home])
      assert.deepEqual(db.getSetting('trashClearBatch:' + id), { rootId: home, stamp: fixed });

    const normal = add(db, home, 'topic', '同毫秒普通删除');
    db.remove(normal.id, 'single');
    assert.equal(db.trashGet(normal.id).deletedAt, fixed);
    assert.equal(db.trashGet(normal.id).parentId, home);
    assert.equal(db.getSetting('trashClearBatch:' + normal.id), null);

    const listed = db.trashList();
    const batchRows = listed.filter(row => row.batchStamp === fixed && row.batchRootId === home);
    assert.deepEqual(batchRows.map(row => row.nodeId).sort(), [a.id, sub.id].sort());
    const normalRow = listed.find(row => row.nodeId === normal.id);
    assert.equal(normalRow.batchRootId, undefined);
    assert.equal(normalRow.batchStamp, undefined);

    db.trashRestore(home, { deletedAt: fixed, verify() {}, batchOnly: true });
    assert.equal(db.getNode(a.id).parentId, home);
    assert.equal(db.getNode(sub.id).parentId, a.id);
    assert.equal(db.getNode(normal.id), null);
    assert.ok(db.trashGet(normal.id));
    assert.throws(
      () => db.trashRestore(home, { deletedAt: fixed, verify() {}, batchOnly: true }),
      /垃圾桶里没有这张卡片/,
    );
    assert.equal(db.getSetting('trashClearBatch:' + a.id), null);
    assert.equal(db.getSetting('trashClearBatch:' + sub.id), null);
    assert.equal(db.getSetting('trashClearBatch:' + home), null);

    const lonely = add(db, home, 'topic', '孤立普通删除');
    db.remove(lonely.id, 'single');
    assert.equal(db.trashGet(lonely.id).deletedAt, fixed);
    assert.throws(
      () => db.trashRestore(home, { deletedAt: fixed, verify() {}, batchOnly: true }),
      /垃圾桶里没有这张卡片/,
    );

    const diaryCard = add(db, diary.id, 'topic', '日记卡');
    const diaryCleared = db.clearFolder(diary.id);
    assert.equal(diaryCleared.cleared, 1);
    assert.deepEqual(db.getSetting('trashClearBatch:' + diaryCard.id), {
      rootId: diary.id,
      stamp: diaryCleared.deletedAt,
    });
    assert.throws(
      () => db.trashRestore(home, { deletedAt: diaryCleared.deletedAt, verify() {}, batchOnly: true }),
      /垃圾桶里没有这张卡片/,
    );
    // 显式标识与删除毫秒不一致时不匹配；一致时才被认出，且单项恢复仍可清理标识。
    db.setSetting('trashClearBatch:' + lonely.id, { rootId: home, stamp: fixed + 1 });
    assert.equal(db.trashList().find(row => row.nodeId === lonely.id).batchRootId, undefined);
    assert.throws(
      () => db.trashRestore(home, { deletedAt: fixed + 1, verify() {}, batchOnly: true }),
      /垃圾桶里没有这张卡片/,
    );
    db.setSetting('trashClearBatch:' + lonely.id, { rootId: home, stamp: fixed });
    assert.equal(db.trashList().find(row => row.nodeId === lonely.id).batchStamp, fixed);
    db.trashRestore(diary.id, { deletedAt: diaryCleared.deletedAt, verify() {}, batchOnly: true });
    assert.equal(db.getNode(diaryCard.id).parentId, diary.id);
    db.trashRestore(lonely.id);
    assert.equal(db.getNode(lonely.id).parentId, home);
    assert.equal(db.getSetting('trashClearBatch:' + lonely.id), null);
  } finally {
    Date.now = realNow;
  }
});

test('连续清空批次按显式标识分别恢复：单项恢复保留，旧数据无标识时仍可整体撤销', t => {
  const dir = tempDir('kn-clear-batches-marker-');
  const db = new Repository(dir);
  cleanup(t, dir, () => db.close());
  const home = db.ensureDefaultFolder();
  const diary = add(db, home, 'folder', '日记');
  const realNow = Date.now;
  let clock = realNow() + 60000;
  Date.now = () => (clock += 10);
  try {
    const first = add(db, home, 'topic', '第一批');
    const firstSub = add(db, first.id, 'topic', '第一批子项');
    const r1 = db.clearFolder(home);
    const second = add(db, home, 'topic', '第二批');
    const r2 = db.clearFolder(home);
    assert.ok(r2.deletedAt > r1.deletedAt);
    const diaryCard = add(db, diary.id, 'topic', '日记批次');
    const r3 = db.clearFolder(diary.id);
    assert.ok(r3.deletedAt > r2.deletedAt);

    const listed = db.trashList();
    const rowOf = id => listed.find(row => row.nodeId === id);
    assert.deepEqual([rowOf(first.id).batchRootId, rowOf(first.id).batchStamp], [home, r1.deletedAt]);
    assert.deepEqual([rowOf(firstSub.id).batchRootId, rowOf(firstSub.id).batchStamp], [home, r1.deletedAt]);
    assert.deepEqual([rowOf(second.id).batchRootId, rowOf(second.id).batchStamp], [home, r2.deletedAt]);
    assert.deepEqual([rowOf(diaryCard.id).batchRootId, rowOf(diaryCard.id).batchStamp], [diary.id, r3.deletedAt]);

    // 错误根 + 正确戳：拒绝。
    assert.throws(
      () => db.trashRestore(home, { deletedAt: r3.deletedAt, verify() {}, batchOnly: true }),
      /垃圾桶里没有这张卡片/,
    );
    assert.throws(
      () => db.trashRestore(diary.id, { deletedAt: r2.deletedAt, verify() {}, batchOnly: true }),
      /垃圾桶里没有这张卡片/,
    );

    db.trashRestore(home, { deletedAt: r2.deletedAt, verify() {}, batchOnly: true });
    assert.equal(db.getNode(second.id).parentId, home);
    assert.equal(db.getNode(first.id), null);
    assert.equal(db.getNode(firstSub.id), null);
    assert.equal(db.getNode(diaryCard.id), null);
    assert.equal(db.getSetting('trashClearBatch:' + second.id), null);
    assert.equal(db.trashGet(home).deletedAt, r2.deletedAt, '仍有待恢复批次时保留默认文件夹批次记录');
    // 过期：第二批重复请求被拒绝。
    assert.throws(
      () => db.trashRestore(home, { deletedAt: r2.deletedAt, verify() {}, batchOnly: true }),
      /垃圾桶里没有这张卡片/,
    );

    db.trashRestore(first.id);
    assert.equal(db.getNode(first.id).parentId, home);
    assert.equal(db.getNode(firstSub.id), null);
    assert.equal(db.getSetting('trashClearBatch:' + first.id), null);
    assert.equal(db.trashList().find(row => row.nodeId === firstSub.id).batchStamp, r1.deletedAt);
    db.trashRestore(home, { deletedAt: r1.deletedAt, verify() {}, batchOnly: true });
    assert.equal(db.getNode(firstSub.id).parentId, first.id);
    assert.equal(db.getSetting('trashClearBatch:' + firstSub.id), null);
    assert.equal(db.trashGet(home), undefined, '全部批次恢复后清除默认文件夹批次记录');
    assert.equal(db.getSetting('trashClearBatch:' + home), null);

    db.trashRestore(diary.id, { deletedAt: r3.deletedAt, verify() {}, batchOnly: true });
    assert.equal(db.getNode(diaryCard.id).parentId, diary.id);
    assert.equal(db.trashList().length, 0);
    assert.deepEqual(db.query('PRAGMA foreign_key_check').all(), []);
  } finally {
    Date.now = realNow;
  }

  const legacy = new Repository(join(dir, 'legacy'));
  try {
    const legacyHome = legacy.ensureDefaultFolder();
    const old = add(legacy, legacyHome, 'topic', '旧批次卡');
    const cleared = legacy.clearFolder(legacyHome);
    legacy.query("DELETE FROM settings WHERE key GLOB 'trashClearBatch:*'").run();
    assert.equal(legacy.trashList().find(row => row.nodeId === old.id).batchRootId, undefined);
    assert.throws(
      () => legacy.trashRestore(legacyHome, { deletedAt: cleared.deletedAt, verify() {}, batchOnly: true }),
      /垃圾桶里没有这张卡片/,
    );
    legacy.trashRestore(legacyHome);
    assert.equal(legacy.getNode(old.id).parentId, legacyHome);
    assert.equal(legacy.trashList().length, 0);
  } finally {
    legacy.close();
  }
});

test('Worker 回收站按批次恢复：列表带批次标识，伪造与过期请求被拒绝，单项恢复保留', async t => {
  const dir = tempDir('kn-trash-batch-worker-');
  const libraryDir = join(dir, 'db');
  const { repository: initDb } = await openLibraryV48(libraryDir, join(dir, 'backup'), Date.now());
  initDb.close();
  const client = new DatabaseClient(
    new Worker(path.resolve(__dirname, '../dist/worker.cjs'), {
      workerData: { libraryDir, expectedSchema: 48, locale: 'zh-CN' },
    }),
    () => {},
  );
  t.after(async () => {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await client.ready;
  const request = (action, payload) => client.request(action, payload);
  const home = 'folder:unfiled';
  const parent = (await request('create', { kind: 'topic', parentId: home, title: '批次根卡' })).node;
  const child = (await request('create', { kind: 'topic', parentId: parent.id, title: '批次子卡' })).node;
  const cleared = await request('clearFolder', { id: home });
  assert.equal(cleared.cleared, 2);
  assert.equal(typeof cleared.deletedAt, 'number');
  await new Promise(resolve => setTimeout(resolve, 10));
  const normal = (await request('create', { kind: 'topic', parentId: home, title: '普通单删' })).node;
  await request('remove', { id: normal.id, mode: 'single' });

  const listed = await request('trashList', { limit: 100 });
  const rowOf = id => listed.find(row => row.nodeId === id);
  assert.deepEqual([rowOf(parent.id).batchRootId, rowOf(parent.id).batchStamp], [home, cleared.deletedAt]);
  assert.deepEqual([rowOf(child.id).batchRootId, rowOf(child.id).batchStamp], [home, cleared.deletedAt]);
  assert.equal(rowOf(normal.id).batchRootId, undefined);
  assert.equal(rowOf(normal.id).batchStamp, undefined);
  assert.ok(rowOf(normal.id).deletedAt > cleared.deletedAt);

  await assert.rejects(
    request('trashRestore', { id: home, batchStamp: rowOf(normal.id).deletedAt }),
    /垃圾桶里没有这张卡片/,
  );
  const diary = (await request('children', { parentId: home })).items.find(item => item.title === '日记');
  await assert.rejects(request('trashRestore', { id: diary.id, batchStamp: cleared.deletedAt }), /垃圾桶里没有这张卡片/);

  await request('trashRestore', { id: home, batchStamp: cleared.deletedAt });
  assert.equal((await request('get', { id: parent.id })).parentId, home);
  assert.equal((await request('get', { id: child.id })).parentId, parent.id);
  assert.equal(await request('get', { id: normal.id }), null);
  await assert.rejects(
    request('trashRestore', { id: home, batchStamp: cleared.deletedAt }),
    /垃圾桶里没有这张卡片/,
  );
  // 单项恢复仍可用。
  await request('trashRestore', { id: normal.id });
  assert.equal((await request('get', { id: normal.id })).parentId, home);
  assert.equal((await request('trashList', { limit: 100 })).length, 0);
});

test('复习牌组与体系文件夹取消分类只把卡片归回默认容器，不删卡不入回收站', async t => {
  const dir = tempDir('kn-zone-cancel-');
  const db = new Repository(dir);
  cleanup(t, dir, () => db.close());
  const service = await StudyService.create(db);
  db.ensureDefaultFolder();
  const deck = db.zones.createContainer('review', '待取消牌组', null);
  const folder = db.zones.createContainer('system', '待取消体系', null);
  const cloze = add(db, 'folder:unfiled', 'cloze', '复习检测卡');
  const material = add(db, 'folder:unfiled', 'material', '体系提取卡');
  service.register(cloze.id, deck);
  service.register(material.id, folder);
  db.zones.removeContainer('review', deck);
  db.zones.removeContainer('system', folder);
  assert.ok(db.getNode(cloze.id));
  assert.ok(db.getNode(material.id));
  assert.equal(db.zones.path('review', cloze.id).at(-1).parentId, 'review-deck:default');
  assert.equal(db.zones.path('system', material.id).at(-1).parentId, 'system-folder:default');
  assert.equal(db.trashList().length, 0);
});
