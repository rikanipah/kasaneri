const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Repository, StudyService, CardCatalog, CardDependencies, DEFAULT_SETTINGS } = require('../dist/storage-test.cjs');

DEFAULT_SETTINGS.learnAheadMinutes = 0;
DEFAULT_SETTINGS.directoryDispersion = false;

const DAY = 86400000;

function withRepo(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'kasaneri-anki-audit-'));
  const db = new Repository(join(dir, 'library'));
  return Promise.resolve().then(() => fn(db)).finally(() => {
    db.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  });
}

function makeCloze(db, service, parentId, title) {
  const node = db.create({ kind: 'cloze', parentId, title, content: '问题 ' + title, answer: '答案 ' + title }).node;
  service.register(node.id);
  service.setEnabled(node.id, true);
  return node;
}

test('Anki 对齐①：复习态 Hard < Good < Easy 严格单调（含 fuzz/负载均衡），毕业 Easy > Good', async () => {
  await withRepo(async db => {
    const now = new Date(Date.UTC(2026, 11, 5, 12, 0, 0)).getTime();
    const service = await StudyService.create(db, () => now);
    const cfg = service.config();
    await service.saveConfig({
      settings: { ...cfg.settings, enableShortTerm: false, reviewFuzz: true, loadBalance: true },
      shortcuts: cfg.shortcuts,
    });
    const folder = db.create({ kind: 'folder', title: '单调性' }).node;
    await service.hierarchyChanged();
    const card = makeCloze(db, service, folder.id, '复习卡');
    // 1) 新卡毕业：Easy 严格大于 Good
    const first = service.startDeck(folder.id, 'cards');
    const pNew = Object.fromEntries(first.item.preview.map(e => [e.rating, e.days]));
    assert.ok(pNew[3] >= 1, '新卡 Good 至少 1 天');
    assert.ok(pNew[4] > pNew[3], `新卡 Easy(${pNew[4]}) 必须严格大于 Good(${pNew[3]})`);
    // 2) 复习态低稳定度边界：即使 fuzz 波动，也保证 Hard < Good < Easy
    const raw = JSON.parse(db.query('SELECT state FROM review_cards WHERE node_id=?').get(card.id).state);
    const reviewState = {
      ...raw, state: 2, stability: 1.2, difficulty: 9.2, reps: 3, scheduledDays: 1,
      lastReviewAt: new Date(now - 2 * DAY).toISOString(),
      dueAt: new Date(now - DAY).toISOString(),
    };
    db.query('UPDATE review_cards SET state=?, stage=2, due_at=? WHERE node_id=?').run(JSON.stringify(reviewState), now - DAY, card.id);
    service.invalidate();
    const snap = service.startDeck(folder.id, 'cards');
    const pRev = Object.fromEntries(snap.item.preview.map(e => [e.rating, e.days]));
    assert.ok(pRev[2] < pRev[3], `复习态 Hard(${pRev[2]}) 必须 < Good(${pRev[3]})`);
    assert.ok(pRev[3] < pRev[4], `复习态 Good(${pRev[3]}) 必须 < Easy(${pRev[4]})`);
  });
});

test('Anki 对齐②：retrievability / relative 排序按 lastReviewAt 与真实 FSRS 遗忘曲线计算', async () => {
  await withRepo(async db => {
    const now = new Date(Date.UTC(2026, 11, 20, 12, 0, 0)).getTime();
    const service = await StudyService.create(db, () => now);
    const folder = db.create({ kind: 'folder', title: '遗忘排序' }).node;
    await service.hierarchyChanged();
    const highStability = makeCloze(db, service, folder.id, '高稳定度久逾期');
    const lowStability = makeCloze(db, service, folder.id, '低稳定度刚逾期');
    // highStability: stability=100, elapsed=15d (scheduled=10d, overdue 5d) -> R 很高 (~0.98), relative=1.5
    // lowStability:  stability=2,   elapsed=6d  (scheduled=2d,  overdue 4d) -> R 很低 (~0.75), relative=3.0
    // 旧代码用 dueAt 算 elapsed（会误判 highStability 逾期 5d > lowStability 逾期 4d），修复后 lowStability 遗忘度更低且相对逾期更大。
    const seed = (node, stability, scheduledDays, elapsedDays) => {
      const raw = JSON.parse(db.query('SELECT state FROM review_cards WHERE node_id=?').get(node.id).state);
      const last = now - elapsedDays * DAY;
      const due = last + scheduledDays * DAY;
      const state = { ...raw, state: 2, stability, difficulty: 5, reps: 4, scheduledDays, lastReviewAt: new Date(last).toISOString(), dueAt: new Date(due).toISOString() };
      db.query('UPDATE review_cards SET state=?, stage=2, due_at=? WHERE node_id=?').run(JSON.stringify(state), due, node.id);
    };
    seed(highStability, 100, 10, 15);
    seed(lowStability, 2, 2, 6);
    const cfg = service.config();
    for (const [order, expectedFirst] of [
      ['retrievability', lowStability.id],
      ['retrievabilityDesc', highStability.id],
      ['relative', lowStability.id],
    ]) {
      await service.saveConfig({ settings: { ...cfg.settings, reviewOrder: order }, shortcuts: cfg.shortcuts });
      const snap = service.startDeck(folder.id, 'cards');
      assert.equal(snap.item.id, expectedFirst, `reviewOrder=${order} 首卡应为 ${expectedFirst}`);
      service.stop();
    }
  });
});

test('Anki 对齐③：跨天学习步保持 learning 状态，日内步 fuzz 不越过学习日边界，单步 Hard 封顶', async () => {
  await withRepo(async db => {
    // 1) ['10m', '1d']：新卡评 Good 后应进入第 2 步（1d），仍为 stage=1, day_learning=1（不提前毕业）
    const noon = new Date(Date.UTC(2026, 11, 5, 12, 0, 0)).getTime();
    let now = noon;
    const service = await StudyService.create(db, () => now);
    const cfg = service.config();
    await service.saveConfig({
      settings: { ...cfg.settings, enableShortTerm: true, learningSteps: ['10m', '1d'], learningStepFuzz: false, dayStartHour: 4 },
      shortcuts: cfg.shortcuts,
    });
    const folder = db.create({ kind: 'folder', title: '跨天步' }).node;
    await service.hierarchyChanged();
    const c1 = makeCloze(db, service, folder.id, '跨天学习卡');
    const s1 = service.startDeck(folder.id, 'cards');
    service.grade({ sessionId: s1.sessionId, token: s1.item.token, revision: s1.item.revision, rating: 3 });
    const row1 = db.query('SELECT stage, day_learning, learning_step FROM review_cards WHERE node_id=?').get(c1.id);
    assert.equal(row1.stage, 1, '1d 学习步应保持在学习态 stage=1');
    assert.equal(row1.day_learning, 1, '1d 学习步应标记为 day_learning=1');
    assert.equal(row1.learning_step, 1);

    // 2) 03:52 评 5m 日内步 + fuzz=true：base=5m < 8m，fuzz 不得推过 04:00 边界
    now = new Date(Date.UTC(2026, 11, 6, 3, 52, 0)).getTime();
    const nextDayAt = new Date(Date.UTC(2026, 11, 6, 4, 0, 0)).getTime();
    await service.saveConfig({
      settings: { ...cfg.settings, enableShortTerm: true, learningSteps: ['5m', '6m'], learningStepFuzz: true, dayStartHour: 4 },
      shortcuts: cfg.shortcuts,
    });
    const f2 = db.create({ kind: 'folder', title: '边界步' }).node;
    await service.hierarchyChanged();
    const c2 = makeCloze(db, service, f2.id, '临近换日卡');
    const s2 = service.startDeck(f2.id, 'cards');
    service.grade({ sessionId: s2.sessionId, token: s2.item.token, revision: s2.item.revision, rating: 1 });
    const row2 = db.query('SELECT stage, day_learning, due_at FROM review_cards WHERE node_id=?').get(c2.id);
    assert.equal(row2.stage, 1);
    assert.equal(row2.day_learning, 0, '未跨学习日边界的日内步不得被 fuzz 升级成 day_learning=1');
    assert.ok(row2.due_at < nextDayAt, '日内步 fuzz 必须钳制在 04:00 之前');

    // 3) 单步 ['3d'] 的 Hard 封顶：min(1.5*3d, 3d+1d) = 4d
    now = noon;
    await service.saveConfig({
      settings: { ...cfg.settings, enableShortTerm: true, learningSteps: ['3d'], learningStepFuzz: false, dayStartHour: 4 },
      shortcuts: cfg.shortcuts,
    });
    const f3 = db.create({ kind: 'folder', title: '单步Hard' }).node;
    await service.hierarchyChanged();
    const c3 = makeCloze(db, service, f3.id, '单步三日卡');
    const s3 = service.startDeck(f3.id, 'cards');
    const hardPreview = s3.item.preview.find(e => e.rating === 2);
    const expectedHardDue = new Date(Date.UTC(2026, 11, 9, 4, 0, 0)).getTime();
    assert.equal(hardPreview.dueAt, expectedHardDue, '单步 3d 的 Hard 应封顶为 4 天（min(4.5d, 4d) = 4d 对齐到 12/9 04:00）');
  });
});

test('Anki 对齐④：newCardsIgnoreReviewLimit=false 联动扣减新卡，跨天学习步受复习额度约束', async () => {
  await withRepo(async db => {
    const now = new Date(Date.UTC(2026, 11, 5, 12, 0, 0)).getTime();
    const service = await StudyService.create(db, () => now);
    const cfg = service.config();
    await service.saveConfig({
      settings: { ...cfg.settings, newCardsIgnoreReviewLimit: false, newPerDay: 5, reviewPerDay: 5 },
      shortcuts: cfg.shortcuts,
    });
    const folder = db.create({ kind: 'folder', title: '额度联动' }).node;
    const deckId = db.zones.createContainer('review', '联动复习牌组');
    await service.hierarchyChanged();
    const reviews = Array.from({ length: 4 }, (_, i) => makeCloze(db, service, folder.id, '复习' + i));
    const fresh = Array.from({ length: 5 }, (_, i) => makeCloze(db, service, folder.id, '新卡' + i));
    db.zones.moveCards('review', [...reviews, ...fresh].map(n => n.id), deckId);
    for (const card of reviews) {
      const raw = JSON.parse(db.query('SELECT state FROM review_cards WHERE node_id=?').get(card.id).state);
      const state = { ...raw, state: 2, stability: 5, difficulty: 5, reps: 2, scheduledDays: 5, lastReviewAt: new Date(now - 6 * DAY).toISOString(), dueAt: new Date(now - DAY).toISOString() };
      db.query('UPDATE review_cards SET state=?, stage=2, due_at=? WHERE node_id=?').run(JSON.stringify(state), now - DAY, card.id);
    }
    service.invalidate();
    const counts = service.reviewDeckCounts()[deckId];
    assert.equal(counts.review, 4);
    assert.equal(counts.new, 1, 'reviewPerDay=5 已占 4 张复习，newCardsIgnoreReviewLimit=false 时新卡只剩 1 张');
    const snap = service.startDeck(deckId, 'cards');
    assert.equal(snap.counts.review, 4);
    assert.equal(snap.counts.new, 1, '会话计数与牌组计数一致');

    // 跨天学习步（day_learning=1）受 reviewPerDay 约束，日内步（day_learning=0）不受约束
    const deck2 = db.zones.createContainer('review', '跨天学习额度');
    await service.hierarchyChanged();
    await service.saveDeckConfig({ folderId: deck2, overrides: { reviewPerDay: 1, newPerDay: 5 } });
    const dl1 = makeCloze(db, service, folder.id, '跨天学习1');
    const dl2 = makeCloze(db, service, folder.id, '跨天学习2');
    const il1 = makeCloze(db, service, folder.id, '日内学习1');
    db.zones.moveCards('review', [dl1.id, dl2.id, il1.id], deck2);
    db.query('UPDATE review_cards SET stage=1, day_learning=1, due_at=? WHERE node_id IN (?,?)').run(now - 1000, dl1.id, dl2.id);
    db.query('UPDATE review_cards SET stage=1, day_learning=0, due_at=? WHERE node_id=?').run(now - 1000, il1.id);
    service.invalidate();
    const c2 = service.reviewDeckCounts()[deck2];
    assert.equal(c2.learning, 2, '1 张日内学习（不占额度）+ 1 张跨天学习（被 reviewPerDay=1 封顶）= 2');
  });
});

test('Anki 对齐⑤：跨 04:00 学习日切换时，活跃会话自动换日重建队列', async () => {
  await withRepo(async db => {
    let now = new Date(Date.UTC(2026, 11, 5, 3, 55, 0)).getTime();
    const fourAm = new Date(Date.UTC(2026, 11, 5, 4, 0, 0)).getTime();
    const service = await StudyService.create(db, () => now);
    const folder = db.create({ kind: 'folder', title: '跨日会话' }).node;
    await service.hierarchyChanged();
    const card = makeCloze(db, service, folder.id, '凌晨到期卡');
    db.query('UPDATE review_cards SET stage=2, due_at=? WHERE node_id=?').run(fourAm, card.id);
    service.invalidate();
    const before = service.startDeck(folder.id, 'cards');
    assert.equal(before.item, null, '03:55 尚未到 04:00');
    now = new Date(Date.UTC(2026, 11, 5, 4, 5, 0)).getTime();
    const after = service.refresh('cards');
    assert.equal(after.item?.id, card.id, '04:05 自动检测跨日并重建队列出卡');
  });
});

test('待办修复：23:00 时 pushPreview.laterDays / readDays 按学习日口径精确展示且 read 对齐学习日', async () => {
  await withRepo(async db => {
    const lateNight = new Date(Date.UTC(2026, 11, 5, 23, 0, 0)).getTime();
    const service = await StudyService.create(db, () => lateNight);
    const cfg = service.config();
    await service.saveConfig({
      settings: { ...cfg.settings, dayStartHour: 4, readingInitialDays: 1, readingLaterDays: 2 },
      shortcuts: cfg.shortcuts,
    });
    const folder = db.create({ kind: 'folder', title: '待办预览' }).node;
    await service.hierarchyChanged();
    const topic = db.create({ kind: 'topic', parentId: folder.id, title: '主题', content: '正文' }).node;
    service.register(topic.id);
    const snap = service.startDeck(folder.id, 'reading');
    assert.equal(snap.item.pushPreview.laterDays, 2, '23:00 推迟 2 个学习日，按钮天数应显示 2 天而非 1 天');
    assert.equal(snap.item.pushPreview.readDays, 1, '首读 1 天应显示 1 天');
    service.grade({ sessionId: snap.sessionId, token: snap.item.token, revision: snap.item.revision, action: 'read' });
    const expectedDue = new Date(Date.UTC(2026, 11, 6, 4, 0, 0)).getTime();
    const row = db.query('SELECT due_at FROM reading_state WHERE node_id=?').get(topic.id);
    assert.equal(row.due_at, expectedDue, 'read >= 1 天应对齐到次日 04:00 学习日边界');
  });
});

test('收尾回归：存量非检测卡先修边在 list/prerequisites/blocked 中一致忽略，选卡器 cardKind=cloze 只列检测卡，跨天步下 Easy > Good', async () => {
  await withRepo(async db => {
    const now = new Date(Date.UTC(2026, 11, 5, 12, 0, 0)).getTime();
    const service = await StudyService.create(db, () => now);
    const cfg = service.config();
    await service.saveConfig({
      settings: { ...cfg.settings, enableShortTerm: true, learningSteps: ['10m', '2d'], learningStepFuzz: false, reviewFuzz: false, loadBalance: false, dayStartHour: 4 },
      shortcuts: cfg.shortcuts,
    });
    const folder = db.create({ kind: 'folder', title: '收尾验证' }).node;
    await service.hierarchyChanged();
    const clozeA = makeCloze(db, service, folder.id, '检测A');
    const clozeB = makeCloze(db, service, folder.id, '检测B');
    const topic = db.create({ kind: 'topic', parentId: folder.id, title: '主题T', content: '正文' }).node;
    // 1) 手动注入存量非检测卡先修边：blocked / list / prerequisites 必须全部静默忽略
    db.query("INSERT INTO card_dependency_overrides(prerequisite_id,dependent_id,mode,origin) VALUES(?,?,'require','manual')").run(topic.id, clozeA.id);
    const deps = new CardDependencies(db);
    assert.equal(deps.blocked().has(clozeA.id), false);
    assert.deepEqual(deps.list(clozeA.id), []);
    assert.deepEqual(deps.prerequisites(clozeA.id), []);

    // 2) 选卡器 cardKind='cloze' 只返回其他检测卡，不返回主题/提取卡
    const catalog = new CardCatalog(db);
    const picked = catalog.list({ pick: { sourceId: clozeA.id, kind: 'memory', scope: 'all', cardKind: 'cloze' } }).items.map(r => r.id);
    assert.deepEqual(picked, [clozeB.id]);

    // 3) 跨天学习步 ['10m', '2d'] 下，新卡评 Easy 必须严格大于 Good 的 2 天跨日学习步
    const snap = service.startDeck(folder.id, 'cards');
    const easyPreview = snap.item.preview.find(e => e.rating === 4);
    assert.ok(easyPreview.days >= 3, `跨天步 2d 时 Easy(${easyPreview.days}) 必须 >= 3 天`);
  });
});
