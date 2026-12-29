'use strict';

/** 排程审计回归：FSRS-6 本地学习日历 chrono、>500 复习卡不饿死新卡与同日先修、待办轻松日独立生效、记录遗忘清搁置。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { DEFAULT_SETTINGS, StudyService, normalizeSettings, openLibraryV48 } = require('../dist/storage-test.cjs');

async function makeEnv(t, initialNow, patch = {}) {
  const root = mkdtempSync(join(tmpdir(), 'kn-sched-audit-'));
  let now = initialNow;
  const repo = (await openLibraryV48(join(root, 'library'), join(root, 'backup'), now)).repository;
  t.after(() => {
    repo.close();
    rmSync(root, { recursive: true, force: true });
  });
  const study = await StudyService.create(repo, () => now);
  const cfg = study.config();
  await study.saveConfig({
    ...cfg,
    settings: normalizeSettings({
      ...DEFAULT_SETTINGS,
      ...cfg.settings,
      fsrsVersion: 'FSRS-6',
      dayStartHour: 4,
      loadBalance: false,
      reviewFuzz: false,
      learningStepFuzz: false,
      easyDays: [1, 1, 1, 1, 1, 1, 1],
      ...patch,
    }),
  });
  return {
    repo,
    study,
    now: () => now,
    setNow: v => {
      now = v;
    },
  };
}

test('FSRS-6 实时排程按本地学习日（dayStartHour=4）计算 elapsedDays，不因跨 UTC 午夜或早起错判', async t => {
  // 使用本地时区绝对钟点：同学习日 07:30 -> 08:10（在 UTC+8 恰好跨 UTC 00:00）
  const d1Morning0730 = new Date(2026, 2, 10, 7, 30).getTime();
  const d1Morning0810 = new Date(2026, 2, 10, 8, 10).getTime();
  const d1Morning0900 = new Date(2026, 2, 10, 9, 0).getTime();
  const d2Early0630 = new Date(2026, 2, 11, 6, 30).getTime();

  const env = await makeEnv(t, d1Morning0730, {
    learningSteps: ['1m', '10m'],
    relearningSteps: ['10m'],
  });
  const folder = env.repo.create({ parentId: null, kind: 'folder', title: '时区校验' }).node;
  const c1 = env.repo.create({ parentId: folder.id, kind: 'cloze', title: '跨UTC同学习日', content: 'Q', answer: 'A' }).node;
  const c2 = env.repo.create({ parentId: folder.id, kind: 'cloze', title: '早起跨学习日', content: 'Q', answer: 'A' }).node;
  env.study.register(c1.id);
  env.study.register(c2.id);
  env.study.setEnabled(c1.id, true);

  // c1：07:30 第一次 Good（进 10m 步），08:10 第二次 Good（同学习日，elapsedDays 必须为 0）
  let snap = env.study.start(null, 'cards');
  assert.equal(snap.item.id, c1.id);
  env.study.grade({ sessionId: snap.sessionId, token: snap.item.token, revision: snap.item.revision, rating: 3 });
  const afterStep1 = JSON.parse(env.repo.query('SELECT state FROM review_cards WHERE node_id=?').get(c1.id).state);
  env.setNow(d1Morning0810);
  snap = env.study.refresh('cards');
  assert.equal(snap.item.id, c1.id);
  env.study.grade({ sessionId: snap.sessionId, token: snap.item.token, revision: snap.item.revision, rating: 3 });
  const afterStep2 = JSON.parse(env.repo.query('SELECT state FROM review_cards WHERE node_id=?').get(c1.id).state);
  // 同学习日（elapsedDays=0）下 FSRS-6 短期步 Good 稳定度不会跳升成跨 1 天增长（2.3065 -> ~6.3）
  assert.ok(
    afterStep2.stability < afterStep1.stability * 1.5,
    `同学习日短期步不应按跨1天暴涨：before=${afterStep1.stability}, after=${afterStep2.stability}`,
  );

  // c2：09:00 复习毕业（1天间隔），次日 06:30（同 UTC 日但在本地已过 04:00 日切）复习，elapsedDays 必须为 1
  env.study.setEnabled(c2.id, true);
  env.setNow(d1Morning0900);
  env.repo.query('UPDATE review_cards SET stage=2, due_at=?, state=? WHERE node_id=?').run(
    new Date(2026, 2, 11, 4, 0).getTime(),
    JSON.stringify({
      cardId: c2.id,
      state: 2,
      scheduleStatus: 'review',
      stability: 2.3065,
      difficulty: 5.1,
      reps: 1,
      lapses: 0,
      scheduledDays: 1,
      finalIntervalDays: 1,
      dueAt: new Date(2026, 2, 11, 4, 0).toISOString(),
      lastReviewAt: new Date(d1Morning0900).toISOString(),
      learningStep: 0,
    }),
    c2.id,
  );
  env.setNow(d2Early0630);
  env.study.stop('cards');
  snap = env.study.start(null, 'cards');
  assert.equal(snap.item.id, c2.id);
  env.study.grade({ sessionId: snap.sessionId, token: snap.item.token, revision: snap.item.revision, rating: 3 });
  const afterDay1 = JSON.parse(env.repo.query('SELECT state FROM review_cards WHERE node_id=?').get(c2.id).state);
  // 跨 1 个本地学习日后，Good 必须触发长期增长（2.3065 -> >5），不能被 UTC 当成 elapsedDays=0 停在 2.3065
  assert.ok(afterDay1.stability > 5, `次日 06:30 复习应按跨1天长期增长：actual=${afterDay1.stability}`);
});

test('到期复习卡超 500 张时：新卡先出不被饿死，且同日到期先修子卡仍在父卡之前', async t => {
  const t0 = new Date(2026, 2, 15, 10, 0).getTime();
  const env = await makeEnv(t, t0, {
    newPerDay: 10,
    reviewPerDay: null,
    newReviewOrder: 'newFirst',
    reviewOrder: 'due',
    directoryDispersion: false,
  });
  const folder = env.repo.create({ parentId: null, kind: 'folder', title: '大库队列' }).node;
  const deckId = 'review-deck:default';
  const lastAt = new Date(2026, 2, 1, 10, 0).toISOString();
  const insertNode = env.repo.db.prepare(
    `INSERT INTO nodes(id,parent_id,kind,title,content,answer,position,created_at,updated_at,folder_id,study_ready,push_ready)
     VALUES(?,?,'cloze',?,'q','a',?,?,?, ?,1,1)`,
  );
  const insertCard = env.repo.db.prepare(
    `INSERT INTO review_cards(node_id,algorithm,algorithm_version,state,due_at,updated_at,stage,enabled,eligible,review_deck_id,folder_id)
     VALUES(?,'fsrs','ts-fsrs/6.0.0:FSRS-6',?,?,?, ?,1,1,?,?)`,
  );
  const iso = new Date(t0).toISOString();
  env.repo.transaction(() => {
    for (let i = 0; i < 520; i++) {
      const id = `rev-${String(i).padStart(4, '0')}`;
      const due = t0 - (600 - i) * 1000;
      insertNode.run(id, folder.id, id, i, iso, iso, folder.id);
      insertCard.run(
        id,
        JSON.stringify({
          cardId: id,
          state: 2,
          scheduleStatus: 'review',
          stability: 10,
          difficulty: 5,
          reps: 2,
          lapses: 0,
          scheduledDays: 10,
          finalIntervalDays: 10,
          dueAt: new Date(due).toISOString(),
          lastReviewAt: lastAt,
          learningStep: 0,
        }),
        due,
        t0,
        2,
        deckId,
        folder.id,
      );
    }
    for (let i = 0; i < 3; i++) {
      const id = `new-${i}`;
      insertNode.run(id, folder.id, id, 600 + i, iso, iso, folder.id);
      insertCard.run(
        id,
        JSON.stringify({
          cardId: id,
          state: 0,
          scheduleStatus: 'new',
          stability: 0,
          difficulty: 0,
          reps: 0,
          lapses: 0,
          scheduledDays: 0,
          dueAt: iso,
          lastReviewAt: null,
          learningStep: 0,
        }),
        t0 - 1000,
        t0,
        0,
        deckId,
        folder.id,
      );
    }
  });
  // rev-0515（落于前 500 之外）是 rev-0000（最早到期父卡）的先修子卡，且已达标（10天 >= 4天）
  env.study.setPrerequisite({ id: 'rev-0000', prerequisiteId: 'rev-0515', mode: 'require' });

  // 1) newFirst：新卡绝不被 520 张到期复习卡挤出
  const snapNewFirst = env.study.start(null, 'cards');
  assert.ok(snapNewFirst.item.id.startsWith('new-'), `newFirst 首卡应为新卡，实际为 ${snapNewFirst.item.id}`);

  // 2) reviewFirst：先修子卡 rev-0515 虽排在第 515 位（超出 500 窗口），仍须被补入队列且严格排在父卡 rev-0000 之前
  env.study.stop('cards');
  const cfg = env.study.config();
  await env.study.saveConfig({ ...cfg, settings: { ...cfg.settings, newReviewOrder: 'reviewFirst' } });
  const snapRevFirst = env.study.start(null, 'cards');
  assert.notEqual(snapRevFirst.item.id, 'rev-0000', '父卡 rev-0000 绝不能排在同日到期先修子卡 rev-0515 之前');
  const fullOrder = [snapRevFirst.item.id, ...env.study.sessions.cards.queue];
  const childIdx = fullOrder.indexOf('rev-0515');
  const parentIdx = fullOrder.indexOf('rev-0000');
  assert.ok(childIdx >= 0 && parentIdx >= 0 && childIdx < parentIdx, `子卡索引(${childIdx})必须小于父卡索引(${parentIdx})`);
});

test('队列外 recordForgotten 对今日搁置卡执行后应清除搁置状态以便立即重学', async t => {
  const t0 = new Date(2026, 2, 15, 10, 0).getTime();
  const env = await makeEnv(t, t0, { relearningSteps: ['10m'] });
  const folder = env.repo.create({ parentId: null, kind: 'folder', title: '遗忘清搁置' }).node;
  const c = env.repo.create({ parentId: folder.id, kind: 'cloze', title: '卡1', content: 'Q', answer: 'A' }).node;
  env.study.register(c.id);
  env.study.setEnabled(c.id, true);
  const snap = env.study.start(null, 'cards');
  env.study.grade({ sessionId: snap.sessionId, token: snap.item.token, revision: snap.item.revision, rating: 4 });
  env.study.stop('cards');

  env.study.bury(c.id, 'cards');
  const before = env.repo.query('SELECT buried_until FROM review_cards WHERE node_id=?').get(c.id);
  assert.ok(before.buried_until > t0);

  env.study.recordForgotten(c.id);
  const after = env.repo.query('SELECT buried_until, stage FROM review_cards WHERE node_id=?').get(c.id);
  const tag = env.repo.query("SELECT 1 FROM node_tags WHERE node_id=? AND tag='buried'").get(c.id);
  assert.equal(after.buried_until, 0);
  assert.equal(after.stage, 3);
  assert.equal(tag, undefined);
});
