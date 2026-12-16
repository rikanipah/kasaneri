const assert = require('node:assert/strict');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { Repository, StudyService } = require('../dist/storage-test.cjs');

function makeRepo(prefix) {
  return new Repository(mkdtempSync(join(tmpdir(), prefix)));
}

function makeFolder(db, title, parentId = null) {
  return db.create({ kind: 'folder', parentId, title }).node;
}

function makeReadyCard(db, study, parentId, title, content = '合成待办正文') {
  const { node } = db.create({ kind: 'topic', parentId, title });
  db.save({ id: node.id, revision: node.revision, content, answer: '' });
  study.register(node.id);
  return node;
}

function submitReading(study, snapshot, action) {
  assert.ok(snapshot.item, `预期存在待办卡片以执行 ${action}`);
  return study.grade({
    sessionId: snapshot.sessionId,
    token: snapshot.item.token,
    revision: snapshot.item.revision,
    action,
  });
}

test('T03-1：默认关闭（readingPerDay = null）时全局与子文件夹待办推送不受限', async () => {
  const db = makeRepo('t03-default-');
  const now = new Date('2026-12-15T10:00:00').getTime();
  try {
    const folderA = makeFolder(db, '目录A');
    const folderB = makeFolder(db, '目录B');
    const study = await StudyService.create(db, () => now);
    assert.equal(study.config().settings.readingPerDay, null);

    for (let i = 0; i < 5; i++) makeReadyCard(db, study, folderA.id, `A-${i}`);
    for (let i = 0; i < 5; i++) makeReadyCard(db, study, folderB.id, `B-${i}`);
    study.invalidate();

    let snap = study.start(null, 'reading');
    assert.equal(snap.counts.readingDue, 10);
    let processed = 0;
    while (snap.item) {
      snap = submitReading(study, snap, 'read');
      processed++;
    }
    assert.equal(processed, 10);
    assert.equal(snap.counts.readingDue, 0);
  } finally {
    db.close();
  }
});

test('T03-2：待办总表法定 100 张场景（推送 60 张 + 待办树主动处理 20 张且 5 张重复评价 => 已用 60、剩余 40）', async () => {
  const db = makeRepo('t03-100-');
  let now = new Date('2026-12-15T10:00:00').getTime();
  try {
    const folderA = makeFolder(db, '待办目录A');
    const folderB = makeFolder(db, '待办目录B');
    const study = await StudyService.create(db, () => now);

    const cfg = study.config();
    await study.saveConfig({ settings: { ...cfg.settings, readingPerDay: 100 }, shortcuts: cfg.shortcuts });

    const allCards = [];
    for (let i = 0; i < 70; i++) allCards.push(makeReadyCard(db, study, folderA.id, `A-${i}`));
    for (let i = 0; i < 70; i++) allCards.push(makeReadyCard(db, study, folderB.id, `B-${i}`));
    study.invalidate();

    // 1) 自动待办推送内处理 60 张不同卡片
    let snap = study.start(null, 'reading');
    const pushedIds = new Set();
    const actions = ['read', 'later', 'dismiss'];
    for (let i = 0; i < 60; i++) {
      assert.ok(snap.item, `第 ${i + 1} 张自动推送卡片应存在`);
      pushedIds.add(snap.item.id);
      snap = submitReading(study, snap, actions[i % actions.length]);
    }
    assert.equal(pushedIds.size, 60);

    // 2) 从待办树（focus 主动选中）另处理 20 张不同卡片
    const untouched = allCards.filter(card => !pushedIds.has(card.id));
    const treeCards = untouched.slice(0, 20);
    for (let i = 0; i < treeCards.length; i++) {
      const focused = study.focus(treeCards[i].id, 'reading');
      assert.equal(focused.item.id, treeCards[i].id);
      submitReading(study, focused, i % 2 === 0 ? 'read' : 'later');
    }

    // 3) 对这 20 张中的 5 张当日重复评价
    for (let i = 0; i < 5; i++) {
      const card = treeCards[i];
      db.query('UPDATE reading_state SET due_at=? WHERE node_id=?').run(now - 1000, card.id);
      study.invalidate();
      const focused = study.focus(card.id, 'reading');
      assert.equal(focused.item.id, card.id);
      submitReading(study, focused, 'read');
    }

    // 断言：已用推送额度为 60，剩余推送额度为 40
    study.invalidate();
    const after = study.start(null, 'reading');
    assert.equal(after.counts.readingDue, 40, '剩余推送额度必须为 40（已用 60）');
    assert.equal(study.folderCountSummary(null).readingDue, 40, '全库摘要剩余推送额度必须为 40');
  } finally {
    db.close();
  }
});

test('T03-3：同卡同日推送内重复处理仅计 1 张（含跨目录移动），撤销唯一推送处理后释放额度', async () => {
  const db = makeRepo('t03-dedup-undo-');
  let now = new Date('2026-12-15T10:00:00').getTime();
  try {
    const folderA = makeFolder(db, '目录A');
    const folderB = makeFolder(db, '目录B');
    const study = await StudyService.create(db, () => now);
    const cfg = study.config();
    await study.saveConfig({ settings: { ...cfg.settings, readingPerDay: 2 }, shortcuts: cfg.shortcuts });

    const c1 = makeReadyCard(db, study, folderA.id, '重复卡');
    makeReadyCard(db, study, folderA.id, '备用卡1');
    makeReadyCard(db, study, folderB.id, '备用卡2');
    makeReadyCard(db, study, folderB.id, '备用卡3');
    study.setPriority(c1.id, 0);
    study.invalidate();

    // 第一次推送处理 c1 -> 已用 1，剩余 1
    let snap = study.start(null, 'reading');
    assert.equal(snap.item.id, c1.id);
    snap = submitReading(study, snap, 'read');
    assert.equal(snap.counts.readingDue, 1);

    // 同日将 c1 移到目录 B 并重新到期，再次通过自动推送处理 c1 -> 同卡同日去重仍只计 1，剩余仍为 1
    db.move(c1.id, folderB.id);
    db.query('UPDATE reading_state SET due_at=? WHERE node_id=?').run(now - 1000, c1.id);
    await study.hierarchyChanged();
    let snap2 = study.start(null, 'reading');
    assert.equal(snap2.item.id, c1.id);
    snap2 = submitReading(study, snap2, 'later');
    assert.equal(snap2.counts.readingDue, 1, '同卡同日跨目录再次推送处理后仍只计 1 张，剩余应保持 1');

    // 切到下一学习日：推送处理 1 张后撤销，该 1 张额度随之释放
    now += 86400000;
    study.invalidate();
    const nextDay = study.start(null, 'reading');
    assert.equal(nextDay.counts.readingDue, 2);
    const firstToken = nextDay.item.token;
    const afterOne = submitReading(study, nextDay, 'read');
    assert.equal(afterOne.counts.readingDue, 1);

    const undone = study.undo(firstToken, nextDay.sessionId);
    assert.equal(undone.counts.readingDue, 2, '撤销当日唯一推送处理后额度应完整释放回 2');
  } finally {
    db.close();
  }
});

test('T03-4：置于末尾（soon）不占额度、不写 reading_log、可撤销回到当前卡', async () => {
  const db = makeRepo('t03-soon-');
  const now = new Date('2026-12-15T10:00:00').getTime();
  try {
    const folder = makeFolder(db, '目录A');
    const study = await StudyService.create(db, () => now);
    const cfg = study.config();
    await study.saveConfig({ settings: { ...cfg.settings, readingPerDay: 1 }, shortcuts: cfg.shortcuts });

    const c1 = makeReadyCard(db, study, folder.id, '第一张');
    const c2 = makeReadyCard(db, study, folder.id, '第二张');
    study.setPriority(c1.id, 0);
    study.invalidate();

    let snap = study.start(null, 'reading');
    assert.equal(snap.item.id, c1.id);
    assert.equal(snap.counts.readingDue, 1);

    snap = submitReading(study, snap, 'soon');
    assert.equal(snap.item.id, c2.id);
    assert.equal(snap.counts.readingDue, 1, '置于末尾不得消耗每日额度');
    assert.equal(db.query('SELECT count(*) n FROM reading_log').get().n, 0, '置于末尾不得写入 reading_log');

    const restored = study.unqueue(c1.id);
    assert.equal(restored.item.id, c1.id, '撤销置于末尾应恢复原卡到队首');
    assert.equal(restored.counts.readingDue, 1);
    assert.equal(db.query('SELECT count(*) n FROM reading_log').get().n, 0);
  } finally {
    db.close();
  }
});

test('T03-5：跨普通文件夹满额防绕过与满额后待办树主动处理放行', async () => {
  const db = makeRepo('t03-cross-folder-');
  const now = new Date('2026-12-15T10:00:00').getTime();
  try {
    const folderA = makeFolder(db, '普通目录A');
    const folderB = makeFolder(db, '普通目录B');
    const study = await StudyService.create(db, () => now);
    const cfg = study.config();
    await study.saveConfig({ settings: { ...cfg.settings, readingPerDay: 3 }, shortcuts: cfg.shortcuts });

    for (let i = 0; i < 4; i++) makeReadyCard(db, study, folderA.id, `A-${i}`);
    const bCards = [];
    for (let i = 0; i < 4; i++) bCards.push(makeReadyCard(db, study, folderB.id, `B-${i}`));
    study.invalidate();

    // 在普通目录 A 推送处理满 3 张
    let snapA = study.startDeck(folderA.id, 'reading');
    for (const action of ['read', 'later', 'dismiss']) {
      snapA = submitReading(study, snapA, action);
    }
    assert.equal(snapA.item, null, '目录 A 满额后停止自动推送');
    assert.equal(snapA.counts.readingDue, 0);

    // 切换到普通目录 B 启动自动推送 -> 必须共享全局额度，0 张可推
    const snapB = study.startDeck(folderB.id, 'reading');
    assert.equal(snapB.item, null, '全局额度用满后切入普通目录 B 严禁绕过额度继续自动推送');
    assert.equal(snapB.counts.readingDue, 0);

    // 切回全库自动推送 -> 同样为 0 张可推
    const snapGlobal = study.start(null, 'reading');
    assert.equal(snapGlobal.item, null);
    assert.equal(snapGlobal.counts.readingDue, 0);

    // 满额状态下从待办树主动 focus 目录 B 内卡片并执行 read / later / dismiss -> 均正常提交不报错
    const activeActions = ['read', 'later', 'dismiss'];
    for (let i = 0; i < activeActions.length; i++) {
      const focused = study.focus(bCards[i].id, 'reading');
      assert.equal(focused.item.id, bCards[i].id);
      const afterActive = submitReading(study, focused, activeActions[i]);
      assert.equal(afterActive.item, null, '主动处理后自动推送队列仍保持满额停止');
      assert.equal(afterActive.counts.readingDue, 0);
    }
    assert.equal(db.query('SELECT count(*) n FROM reading_log WHERE undone_at IS NULL').get().n, 6);
    assert.equal(study.startDeck(folderB.id, 'reading').item, null);
  } finally {
    db.close();
  }
});
