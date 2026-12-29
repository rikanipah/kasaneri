const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, rmSync } = require('node:fs');
const os = require('node:os');
const { join } = require('node:path');
const {
  Repository,
  StudyService,
  CardCatalog,
  CardRelations,
  DirectoryProjection,
  writeDirectoryMove,
  DEFAULT_SETTINGS,
  tagLabel,
  tagFromLabel,
  parseCardSearch,
} = require('../dist/storage-test.cjs');

DEFAULT_SETTINGS.learnAheadMinutes = 0;
DEFAULT_SETTINGS.directoryDispersion = false;
DEFAULT_SETTINGS.learningStepFuzz = false;
DEFAULT_SETTINGS.reviewFuzz = false;

const MIXED_MSG = '所选卡片中包含处于留存判断的卡片，无法执行此操作。请分开选择。';
const parentTmp = os.tmpdir();
mkdirSync(parentTmp, { recursive: true });
const baseNow = Date.now() + 60_000;

function makeRepo() {
  return new Repository(mkdtempSync(join(parentTmp, 'r04-hold-')));
}

function makeCard(db, study, parentId, kind, title, content = '正文内容', answer = '检测答案') {
  const node = db.create({ parentId, kind, title }).node;
  db.save({ id: node.id, revision: 0, content, answer: kind === 'cloze' ? answer : '' });
  study.register(node.id);
  study.invalidate();
  return db.getNode(node.id);
}

function snapshotCard(db, study, id) {
  const node = db.getNode(id);
  const state = study.nodeState(id);
  const rev = db.query('SELECT enabled, due_at, stage, day_learning, review_deck_id FROM review_cards WHERE node_id=?').get(id) ?? null;
  const read = db.query('SELECT enabled, due_at, interval_ms, reps FROM reading_state WHERE node_id=?').get(id) ?? null;
  return {
    parentId: node.parentId,
    folderId: node.folderId,
    priority: node.priority,
    reviewEnabled: state.reviewEnabled,
    pushEnabled: state.pushEnabled,
    dismissed: state.dismissed,
    hold: state.hold,
    rev,
    read,
  };
}

test('R04-1: 四种来源加入留存判断退出两队列并取消/撤销后精确恢复原身份与排程', async () => {
  const db = makeRepo();
  let now = baseNow;
  try {
    const study = await StudyService.create(db, () => now);
    const cfg = study.config();
    await study.saveConfig({ settings: { ...cfg.settings, enableShortTerm: true }, shortcuts: cfg.shortcuts });
    const folder = db.create({ kind: 'folder', title: 'R04源测试' }).node;
    const customDeck = db.zones.createContainer('review', '自定义复习牌组');
    await study.hierarchyChanged();

    // 来源 1a: 复习中（普通复习卡，手动优先级 + 自定义牌组）
    const reviewCard = makeCard(db, study, folder.id, 'cloze', '复习卡');
    db.zones.moveCards('review', [reviewCard.id], customDeck);
    study.setPriority(reviewCard.id, 2);
    study.setEnabled(reviewCard.id, true);

    // 来源 1b: 复习中（短期学习）
    const shortTermCard = makeCard(db, study, folder.id, 'cloze', '短期学习卡');
    study.setEnabled(shortTermCard.id, true);
    const revSess = study.start(null, 'cards');
    const stTarget = revSess.item.id === shortTermCard.id ? revSess : study.focus(shortTermCard.id, 'cards');
    study.grade({ sessionId: stTarget.sessionId, token: stTarget.item.token, revision: stTarget.item.revision, rating: 1 });
    study.stop('cards');
    assert.equal(Number(db.query('SELECT stage FROM review_cards WHERE node_id=?').get(shortTermCard.id).stage), 1);

    // 来源 2: 待办暂停检测卡
    const pausedCloze = makeCard(db, study, folder.id, 'cloze', '待办暂停检测卡');
    study.setEnabled(pausedCloze.id, true);
    study.setEnabled(pausedCloze.id, false);
    study.setPriority(pausedCloze.id, 5);

    // 来源 3: 普通未完成待办卡（主题、提取、未入复习检测）
    const todoTopic = makeCard(db, study, folder.id, 'topic', '普通待办主题');
    const todoMaterial = makeCard(db, study, folder.id, 'material', '普通待办提取');
    const todoCloze = makeCard(db, study, folder.id, 'cloze', '未入复习检测卡');
    study.setPriority(todoTopic.id, 7);

    // 来源 4: 已完成（主题、提取、未入复习检测）
    const dismissedTopic = makeCard(db, study, folder.id, 'topic', '已完成主题');
    const dismissedMaterial = makeCard(db, study, folder.id, 'material', '已完成提取');
    const dismissedCloze = makeCard(db, study, folder.id, 'cloze', '已完成检测卡');
    for (const c of [dismissedTopic, dismissedMaterial, dismissedCloze]) {
      const s = study.startDeck(folder.id, 'reading');
      const focused = s.item?.id === c.id ? s : study.focus(c.id, 'reading');
      study.grade({ sessionId: focused.sessionId, token: focused.item.token, revision: focused.item.revision, action: 'dismiss' });
      study.stop('reading');
      assert.equal(study.nodeState(c.id).dismissed, true);
      assert.equal(study.nodeState(c.id).pushEnabled, false);
      assert.equal(study.nodeState(c.id).reviewEnabled, false);
    }

    // 建立一条关联关系确认不破坏
    const relations = new CardRelations(db);
    relations.addRelated(reviewCard.id, todoTopic.id);

    const allCards = [
      reviewCard,
      shortTermCard,
      pausedCloze,
      todoTopic,
      todoMaterial,
      todoCloze,
      dismissedTopic,
      dismissedMaterial,
      dismissedCloze,
    ];

    const beforeMap = new Map(allCards.map(c => [c.id, snapshotCard(db, study, c.id)]));

    // 验证会话在手卡加入留存判断后立即移出并推进下一张
    const activeReview = study.start(null, 'cards');
    const firstActiveId = activeReview.item.id;
    study.setHold(firstActiveId, true);
    const refreshedReview = study.refresh('cards');
    assert.notEqual(refreshedReview?.item?.id, firstActiveId, '在手复习卡加入留存判断后应立即退出当前会话');
    study.stop('cards');

    // 全部加入留存判断（含重复加入幂等验证）
    for (const c of allCards) {
      study.setHold(c.id, true);
      study.setHold(c.id, true); // 重复调用不得覆盖原始来源
      const st = study.nodeState(c.id);
      assert.equal(st.hold, true);
      assert.equal(st.reviewEnabled, false);
      assert.equal(st.pushEnabled, false);
    }

    // 两队列均为空
    assert.equal(study.start(null, 'cards').item, null, '留存判断卡必须退出复习队列');
    study.stop('cards');
    assert.equal(study.startDeck(folder.id, 'reading').item, null, '留存判断卡必须退出待办队列');
    study.stop('reading');

    // 取消留存判断：逐一验证 100% 精确恢复
    for (const c of allCards) {
      study.setHold(c.id, false);
      const after = snapshotCard(db, study, c.id);
      const before = beforeMap.get(c.id);
      assert.deepEqual(after, before, `卡片 ${c.title} 取消留存判断后应 100% 恢复原状态`);
    }

    // 关联关系仍在
    assert.equal(relations.list(reviewCard.id).some(r => r.childId === todoTopic.id || r.parentId === todoTopic.id), true);
  } finally {
    db.close();
  }
});

test('R04-2: 四棵树隐藏留存判断卡（含子卡投影与牌组非真空护栏）且浏览卡片/搜索正常可见', async () => {
  const db = makeRepo();
  const now = baseNow;
  try {
    const study = await StudyService.create(db, () => now);
    const directory = new DirectoryProjection(db);
    const relations = new CardRelations(db);
    const catalog = new CardCatalog(db, () => now);

    const folder = db.create({ kind: 'folder', title: 'R04主目录' }).node;
    const deckOnlyHold = db.zones.createContainer('review', '仅含留存卡牌组');
    const sysOnlyHold = db.zones.createContainer('system', '仅含留存卡体系夹');
    await study.hierarchyChanged();

    const normalTopic = makeCard(db, study, folder.id, 'topic', 'R04可见主题 关键词');
    const holdTopic = makeCard(db, study, folder.id, 'topic', 'R04留存主题 关键词');
    const childOfHold = makeCard(db, study, holdTopic.id, 'material', 'R04留存主题下的普通子提取 关键词');
    const normalCloze = makeCard(db, study, folder.id, 'cloze', 'R04可见检测 关键词');
    const holdCloze = makeCard(db, study, folder.id, 'cloze', 'R04留存检测 关键词');
    const holdSysMat = makeCard(db, study, folder.id, 'material', 'R04留存体系材料 关键词');
    const childSysMat = makeCard(db, study, folder.id, 'material', 'R04留存体系子材料 关键词');

    db.zones.moveCards('review', [holdCloze.id], deckOnlyHold);
    db.zones.moveCards('system', [holdSysMat.id], sysOnlyHold);
    db.zones.moveCards('system', [childSysMat.id], holdSysMat.id);
    relations.addRelated(normalCloze.id, holdCloze.id);
    relations.addMemoryChild(normalCloze.id, holdTopic.id);
    relations.addPrerequisite(holdCloze.id, normalCloze.id, 'parent');

    study.setHold(holdTopic.id, true);
    study.setHold(holdCloze.id, true);
    study.setHold(holdSysMat.id, true);
    directory.invalidate();

    // 1. 待办树：隐藏 hold 卡，但 hold 卡的普通子卡安全投影且底层 parentId 不变
    const todoItems = directory.children({ parentId: folder.id }).items.map(n => n.id);
    assert.ok(!todoItems.includes(holdTopic.id), '待办树应隐藏留存主题卡');
    assert.ok(!todoItems.includes(holdCloze.id), '待办树应隐藏留存检测卡');
    assert.ok(!todoItems.includes(holdSysMat.id), '待办树应隐藏留存提取卡');
    assert.ok(todoItems.includes(normalTopic.id));
    assert.ok(todoItems.includes(normalCloze.id));
    assert.ok(todoItems.includes(childOfHold.id), '留存卡下的普通子卡应安全投影到可见父级');
    assert.equal(db.getNode(childOfHold.id).parentId, holdTopic.id, '底层 parentId 不得被破坏');

    const todoBranchesIds = directory.branches().flatMap(b => b.items.map(n => n.id));
    assert.ok(!todoBranchesIds.includes(holdTopic.id), '待办树 branches 应隐藏留存卡');
    assert.ok(!todoBranchesIds.includes(holdCloze.id));

    // 2. 复习树：隐藏 hold 检测卡，但非真空护栏阻止 onlyIfEmpty 删除
    assert.deepEqual(db.zones.children('review', deckOnlyHold).items.map(n => n.id), [], '复习树应隐藏留存检测卡');
    const reviewBranchIds = db.zones.branches('review').flatMap(b => b.items.map(n => n.id));
    assert.ok(!reviewBranchIds.includes(holdCloze.id), '复习树 branches 应隐藏留存检测卡');
    assert.throws(
      () => db.zones.removeContainer('review', deckOnlyHold, true),
      /容器已有内容/,
      '非真空护栏：仅含留存卡的牌组不得被 onlyIfEmpty 误删',
    );

    // 3. 体系树：隐藏 hold 材料卡，其普通子材料安全投影，且非真空护栏生效
    const sysItems = db.zones.children('system', sysOnlyHold).items.map(n => n.id);
    assert.ok(!sysItems.includes(holdSysMat.id), '体系树应隐藏留存材料卡');
    assert.ok(sysItems.includes(childSysMat.id), '体系树留存材料下的普通子材料应安全投影');
    const sysBranchIds = db.zones.branches('system').flatMap(b => b.items.map(n => n.id));
    assert.ok(!sysBranchIds.includes(holdSysMat.id), '体系树 branches 应隐藏留存材料卡');
    const sysOnlyHoldEmptyChild = db.zones.createContainer('system', '纯单留存体系夹');
    const soloHoldMat = makeCard(db, study, folder.id, 'material', '单留存体系材料');
    db.zones.moveCards('system', [soloHoldMat.id], sysOnlyHoldEmptyChild);
    study.setHold(soloHoldMat.id, true);
    assert.deepEqual(db.zones.children('system', sysOnlyHoldEmptyChild).items, []);
    assert.throws(
      () => db.zones.removeContainer('system', sysOnlyHoldEmptyChild, true),
      /容器已有内容/,
      '非真空护栏：仅含留存卡的体系文件夹不得被 onlyIfEmpty 误删',
    );

    // 4. 关联树：隐藏 hold 节点，底层关系不变
    for (const branch of [undefined, 'related', 'prerequisite']) {
      const snap = relations.tree(normalCloze.id, branch);
      const ids = snap.rows.map(r => r.id);
      assert.ok(!ids.includes(holdCloze.id), `关联树(${branch ?? 'default'})应隐藏留存检测卡`);
      assert.ok(!ids.includes(holdTopic.id), `关联树(${branch ?? 'default'})应隐藏留存主题卡`);
    }
    assert.ok(relations.list(normalCloze.id).some(r => r.childId === holdCloze.id || r.parentId === holdCloze.id), '底层关联不得被删除');

    // 5. 浏览卡片默认列表、关键词搜索、专属状态筛选、四类前缀及统一文案
    const allBrowse = catalog.list({});
    const browseIds = new Set(allBrowse.items.map(r => r.id));
    assert.ok(browseIds.has(holdTopic.id), '浏览卡片默认列表应包含留存主题卡');
    assert.ok(browseIds.has(holdCloze.id), '浏览卡片默认列表应包含留存检测卡');
    assert.equal(allBrowse.items.find(r => r.id === holdCloze.id).state, 'hold');

    const kwIds = new Set(catalog.list({ query: '关键词' }).items.map(r => r.id));
    assert.ok(kwIds.has(holdCloze.id), '浏览卡片关键词搜索应命中留存卡');

    const holdOnlyIds = new Set(catalog.list({ statuses: ['hold'] }).items.map(r => r.id));
    assert.ok(holdOnlyIds.has(holdTopic.id) && holdOnlyIds.has(holdCloze.id));
    assert.ok(!holdOnlyIds.has(normalCloze.id));

    assert.equal(tagLabel('hold'), '留存判断');
    assert.equal(tagFromLabel('留存判断'), 'hold');
    assert.equal(tagFromLabel('留存判定'), 'hold');
    assert.deepEqual(parseCardSearch('@B 留存判断'), { kinds: null, tag: 'hold', text: '' });
    assert.deepEqual(parseCardSearch('@B 留存判定'), { kinds: null, tag: 'hold', text: '' });

    const bHoldIds = new Set(catalog.list({ query: '@B 留存判断' }).items.map(r => r.id));
    assert.ok(bHoldIds.has(holdCloze.id) && bHoldIds.has(holdTopic.id));
    assert.ok(!bHoldIds.has(normalCloze.id));

    // 四类搜索前缀 @Z / @J / @T / @B
    assert.ok(catalog.list({ query: '@Z 关键词' }).items.every(r => r.kind === 'topic'));
    assert.ok(catalog.list({ query: '@J 关键词' }).items.every(r => r.kind === 'cloze'));
    assert.ok(catalog.list({ query: '@T 关键词' }).items.every(r => r.kind === 'material'));
    assert.ok(catalog.list({ query: '@B 留存判断 关键词' }).items.some(r => r.id === holdCloze.id));
  } finally {
    db.close();
  }
});

test('R04-3: 多选三分支（混选整批零写入法定原文拦截 / 全留存专属操作 / 全普通照常）', async () => {
  const db = makeRepo();
  const now = baseNow;
  try {
    const study = await StudyService.create(db, () => now);
    const directory = new DirectoryProjection(db);
    const folder1 = db.create({ kind: 'folder', title: '文件夹1' }).node;
    const folder2 = db.create({ kind: 'folder', title: '文件夹2' }).node;
    const deck2 = db.zones.createContainer('review', '目标牌组');
    await study.hierarchyChanged();

    const normal1 = makeCard(db, study, folder1.id, 'cloze', '普通卡1');
    const normal2 = makeCard(db, study, folder1.id, 'cloze', '普通卡2');
    const hold1 = makeCard(db, study, folder1.id, 'cloze', '留存卡1');
    const hold2 = makeCard(db, study, folder1.id, 'topic', '留存卡2');
    study.setEnabled(normal1.id, true);
    study.setEnabled(hold1.id, true);
    study.setHold(hold1.id, true);
    study.setHold(hold2.id, true);

    // 1. 混选（normal1 + hold1）：批量启停、批量改型、批量移动均抛出法定原文且整批零写入
    const beforeNormal1 = snapshotCard(db, study, normal1.id);
    const beforeHold1 = snapshotCard(db, study, hold1.id);

    assert.throws(() => study.setEnabledBatch([normal1.id, hold1.id], false), err => err.message === MIXED_MSG);
    assert.throws(() => study.setEnabledBatch([normal1.id, hold1.id], true), err => err.message === MIXED_MSG);
    assert.throws(() => study.changeKindBatch([normal1.id, hold1.id], 'topic'), err => err.message === MIXED_MSG);
    assert.throws(
      () => writeDirectoryMove(db, 'moveCards', { ids: [normal1.id, hold1.id], parentId: folder2.id }),
      err => err.message === MIXED_MSG,
    );
    assert.throws(
      () => db.zones.moveCards('review', [normal1.id, hold1.id], deck2),
      err => err.message === MIXED_MSG,
    );

    // 确认整批零写入
    assert.deepEqual(snapshotCard(db, study, normal1.id), beforeNormal1, '混选拦截后普通卡不得有任何写入');
    assert.deepEqual(snapshotCard(db, study, hold1.id), beforeHold1, '混选拦截后留存卡不得有任何写入');

    study.setHoldBatch([normal1.id, hold1.id], false);
    assert.deepEqual(snapshotCard(db, study, normal1.id), beforeNormal1);
    assert.equal(study.nodeState(hold1.id).reviewEnabled, true);
    study.setHold(hold1.id, true);
    const extra = makeCard(db, study, folder1.id, 'topic', '混选删除');
    const extraHeld = makeCard(db, study, folder1.id, 'topic', '混选删除留存');
    study.setHold(extraHeld.id, true);
    const removeIds = [extra.id, extraHeld.id];
    assert.equal(directory.removalRoots(removeIds).selected, 2);
    db.removeBatch(removeIds);
    for (const id of removeIds) assert.equal(db.getNode(id), null);

    // 2. 全留存判断（hold1 + hold2）：禁止启停/改型/移动，允许批量取消留存与批量删除，不触发混选提示
    assert.throws(
      () => study.setEnabledBatch([hold1.id, hold2.id], true),
      err => err.message !== MIXED_MSG,
    );
    assert.throws(
      () => study.changeKindBatch([hold1.id, hold2.id], 'material'),
      err => err.message !== MIXED_MSG,
    );
    assert.throws(
      () => writeDirectoryMove(db, 'moveCards', { ids: [hold1.id, hold2.id], parentId: folder2.id }),
      err => err.message !== MIXED_MSG,
    );

    // 批量取消留存判断：成功且各自精确恢复原来源
    study.setHoldBatch([hold1.id, hold2.id], false);
    assert.equal(study.nodeState(hold1.id).hold, false);
    assert.equal(study.nodeState(hold1.id).reviewEnabled, true, 'hold1 原为复习卡，批量取消留存应回到复习');
    assert.equal(study.nodeState(hold2.id).hold, false);
    assert.equal(study.nodeState(hold2.id).pushEnabled, true, 'hold2 原为普通待办主题，批量取消留存应回到待办');

    // 重新全留存后测试批量删除
    study.setHold(hold1.id, true);
    study.setHold(hold2.id, true);
    db.removeBatch([hold1.id, hold2.id]);
    assert.equal(db.getNode(hold1.id), null);
    assert.equal(db.getNode(hold2.id), null);

    // 3. 全普通（normal1 + normal2）：批量启停、批量移动、批量改型、批量删除照常
    study.setEnabledBatch([normal1.id, normal2.id], false);
    assert.equal(study.nodeState(normal1.id).reviewEnabled, false);
    assert.equal(study.nodeState(normal2.id).reviewEnabled, false);
    writeDirectoryMove(db, 'moveCards', { ids: [normal1.id, normal2.id], parentId: folder2.id });
    assert.equal(db.getNode(normal1.id).folderId, folder2.id);
    assert.equal(db.getNode(normal2.id).folderId, folder2.id);
    study.changeKindBatch([normal1.id, normal2.id], 'topic');
    assert.equal(db.getNode(normal1.id).kind, 'topic');
    assert.equal(db.getNode(normal2.id).kind, 'topic');
    db.removeBatch([normal1.id, normal2.id]);
    assert.equal(db.getNode(normal1.id), null);
    assert.equal(db.getNode(normal2.id), null);
  } finally {
    db.close();
  }
});

test('R04-4: 已撤销的持留操作不作为取消留存判断的恢复快照来源', async () => {
  const db = makeRepo();
  const now = baseNow;
  try {
    const study = await StudyService.create(db, () => now);
    const folder = db.create({ kind: 'folder', title: 'R04撤销持留来源' }).node;
    const card = makeCard(db, study, folder.id, 'cloze', '撤销快照卡');
    const before = JSON.stringify({
      hold: 0,
      reading: { enabled: 1 },
      review: { enabled: 1 },
    });
    const after = JSON.stringify({ schedule: { hold: 1 } });
    study.setHold(card.id, true);
    db.query(
      "INSERT INTO study_operations(event_id,session_id,node_id,kind,reviewed_at,before_state,after_state,undone_at) VALUES(?,?,?,?,?,?,?,?)",
    ).run('hold-undone-op', 'sync-schedule-v1', card.id, 'schedule', now + 10_000, before, after, now + 10_001);
    study.setHold(card.id, false);
    const state = study.nodeState(card.id);
    assert.equal(state.hold, false);
    assert.equal(state.reviewEnabled, false, '已撤销的持留操作不得把旧快照的复习启用状态恢复回来');
    assert.equal(state.pushEnabled, true);
  } finally {
    db.close();
  }
});

for (const action of ['hold', 'buried']) {
  test(`改型后${action === 'hold' ? '加入留存判断' : '搁置'}时拒绝乱序回滚，逆序撤销可恢复复习`, async () => {
    const db = makeRepo();
    try {
      const study = await StudyService.create(db, () => baseNow);
      const folder = db.create({ kind: 'folder', title: '改型撤销' }).node;
      const { id } = makeCard(db, study, folder.id, 'cloze', '改型前复习卡');
      study.setEnabled(id, true);
      const undo = study.changeKind(id, 'topic').kindChangeUndo;
      const change = action === 'hold' ? study.setHold(id, true) : study.bury(id);
      const snapshot = () => ({
        ...snapshotCard(db, study, id),
        node: db.getNode(id),
        tags: db.query('SELECT tag FROM node_tags WHERE node_id=? ORDER BY tag').all(id),
        until: db.query('SELECT buried_until FROM reading_state WHERE node_id=?').get(id).buried_until,
      });
      const after = snapshot();
      assert.ok(after.tags.some(row => row.tag === action));
      if (action === 'buried') assert.ok(after.until > baseNow);
      assert.throws(() => study.undoChangeKind(undo), /卡片已变化/);
      assert.deepEqual(snapshot(), after);
      if (action === 'hold') study.setHold(id, false);
      else study.undoBury(change, '');
      study.undoChangeKind(undo);
      assert.equal(db.getNode(id).kind, 'cloze');
      assert.equal(study.nodeState(id).reviewEnabled, true);
      assert.equal(snapshot().tags.some(row => row.tag === action), false);
    } finally {
      db.close();
    }
  });
}

test('留存中的复习卡改型后以新待办恢复，保留复习牌组、历史、优先度和搁置', async () => {
  const db = makeRepo();
  let now = baseNow;
  try {
    const study = await StudyService.create(db, () => now);
    const parent = db.create({ kind: 'folder', title: '留存改型' }).node.id;
    const deck = db.zones.createContainer('review', '专用牌组');
    await study.hierarchyChanged();
    for (const kind of ['topic', 'material']) {
      const { id } = makeCard(db, study, parent, 'cloze', kind);
      db.zones.moveCards('review', [id], deck);
      study.setPriority(id, 7);
      study.start(null, 'reading');
      const read = study.focus(id, 'reading');
      study.grade({ sessionId: read.sessionId, token: read.item.token, revision: read.item.revision, action: 'read' });
      study.stop('reading');
      study.setEnabled(id, true);
      study.start(null, 'cards');
      const review = study.focus(id, 'cards');
      study.grade({ sessionId: review.sessionId, token: review.item.token, revision: review.item.revision, rating: 3 });
      study.stop('cards');
      if (kind === 'material') study.bury(id, 'cards');
      const history = () => db.query('SELECT * FROM review_log WHERE node_id=?').all(id);
      const logs = history();
      assert.equal(logs.length, 1);
      const before = snapshotCard(db, study, id);
      assert.ok(before.read.reps > 0);
      study.setHold(id, true);
      study.changeKind(id, kind);
      now += 100;
      study.setHold(id, false);
      const after = snapshotCard(db, study, id);
      assert.equal(after.rev.enabled, 0);
      assert.equal(after.read.enabled, 1);
      const due = new Date(now);
      if (due.getUTCHours() < 4) due.setUTCDate(due.getUTCDate() - 1);
      assert.equal(after.read.due_at, due.setUTCHours(4, 0, 0, 0));
      assert.equal(after.read.reps, 0);
      assert.equal(after.read.interval_ms, 0);
      assert.equal(after.priority, before.priority);
      assert.equal(after.rev.review_deck_id, deck);
      assert.deepEqual(history(), logs);
      assert.equal(db.query('SELECT COUNT(*) AS n FROM reading_log WHERE node_id=?').get(id).n, 1);
      if (kind === 'material') {
        assert.ok(db.query('SELECT buried_until FROM reading_state WHERE node_id=?').get(id).buried_until > now);
        assert.notEqual(study.start(parent, 'reading').item?.id, id);
      }
    }
  } finally {
    db.close();
  }
});

test('留存中的普通待办和已完成卡改型后保留原开关和原排程', async () => {
  const db = makeRepo();
  try {
    const study = await StudyService.create(db, () => baseNow);
    const parent = db.create({ kind: 'folder', title: '待办改型' }).node.id;
    for (const action of ['read', 'dismiss']) {
      const { id } = makeCard(db, study, parent, 'cloze', action);
      study.start(null, 'reading');
      const s = study.focus(id, 'reading');
      study.grade({ sessionId: s.sessionId, token: s.item.token, revision: s.item.revision, action });
      study.stop('reading');
      const before = snapshotCard(db, study, id);
      study.setHold(id, true);
      study.changeKind(id, 'topic');
      study.setHold(id, false);
      const after = snapshotCard(db, study, id);
      assert.deepEqual(after.read, before.read);
      assert.equal(after.dismissed, action === 'dismiss');
      assert.equal(after.pushEnabled, action !== 'dismiss');
      assert.equal(after.reviewEnabled, false);
    }
  } finally {
    db.close();
  }
});

test('留存按本机有效操作顺序恢复来源，回拨时钟后重开不恢复上一轮复习', async () => {
  const dir = mkdtempSync(join(parentTmp, 'hold-clock-'));
  let db = new Repository(dir);
  let now = baseNow;
  try {
    let study = await StudyService.create(db, () => now);
    const parent = db.create({ kind: 'folder', title: '回拨' }).node.id;
    const { id } = makeCard(db, study, parent, 'cloze', '回拨卡');
    study.setEnabled(id, true);
    study.setHold(id, true);
    study.setHold(id, false);
    study.setEnabled(id, false);
    now -= 1000;
    study.setHold(id, true);
    db.close();
    db = new Repository(dir);
    study = await StudyService.create(db, () => now);
    study.setHold(id, false);
    assert.equal(study.nodeState(id).reviewEnabled, false);
    assert.equal(study.nodeState(id).pushEnabled, true);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('同次留存可连续逆序撤销改型，再次留存时旧快照不得改型或覆盖来源', async () => {
  const db = makeRepo();
  try {
    const study = await StudyService.create(db, () => baseNow);
    const parent = db.create({ kind: 'folder', title: '重复留存' }).node.id;
    const { id } = makeCard(db, study, parent, 'cloze', '连续改型');
    study.setEnabled(id, true);
    study.setHold(id, true);
    const first = study.changeKind(id, 'topic').kindChangeUndo;
    const second = study.changeKind(id, 'material').kindChangeUndo;
    study.undoChangeKind(second);
    assert.equal(db.getNode(id).kind, 'topic');
    study.undoChangeKind(first);
    study.setHold(id, false);
    assert.equal(study.nodeState(id).reviewEnabled, true);
    study.setHold(id, true);
    const stale = study.changeKind(id, 'material').kindChangeUndo;
    study.setHold(id, false);
    study.setHold(id, true);
    const before = snapshotCard(db, study, id);
    assert.throws(() => study.undoChangeKind(stale), /卡片已变化/);
    assert.deepEqual(snapshotCard(db, study, id), before);
    assert.equal(db.getNode(id).kind, 'material');
    study.setHold(id, false);
    assert.equal(study.nodeState(id).pushEnabled, true);
    assert.equal(study.nodeState(id).reviewEnabled, false);
  } finally {
    db.close();
  }
});
