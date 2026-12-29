const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const os = require('node:os');
const { join } = require('node:path');
const { Repository, StudyService, DEFAULT_SETTINGS, openLibraryV48 } = require('../dist/storage-test.cjs');

DEFAULT_SETTINGS.learnAheadMinutes = 0;
DEFAULT_SETTINGS.directoryDispersion = false;
DEFAULT_SETTINGS.learningStepFuzz = false;
DEFAULT_SETTINGS.reviewFuzz = false;
DEFAULT_SETTINGS.loadBalance = false;

const roots = [];
test.after(() => {
  for (const dir of roots)
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
});
function repo() {
  const dir = mkdtempSync(join(os.tmpdir(), 'kasaneri-enroll-cancel-'));
  roots.push(dir);
  return new Repository(dir);
}

const base = Date.UTC(2026, 11, 15, 12);
const dayStart = (ms, hour = 4) => Math.floor((ms - hour * 3600000) / 86400000) * 86400000 + hour * 3600000;
const studyDay = (ms, hour, days) => dayStart(ms, hour) + days * 86400000;
async function serviceOf(db, now, settings = {}) {
  const service = await StudyService.create(db, () => now());
  const config = service.config();
  await service.saveConfig({
    settings: {
      ...config.settings,
      enableShortTerm: false,
      loadBalance: false,
      reviewFuzz: false,
      learningStepFuzz: false,
      directoryDispersion: false,
      learnAheadMinutes: 0,
      ...settings,
    },
    shortcuts: config.shortcuts,
  });
  return service;
}
function cloze(db, service, parentId, title, content = '问题', answer = '答案') {
  const node = db.create({ parentId, kind: 'cloze', title }).node;
  db.save({ id: node.id, revision: 0, content, answer });
  service.register(node.id);
  service.invalidate();
  return db.getNode(node.id);
}
function grade(service, snapshot, rating) {
  return service.grade({
    sessionId: snapshot.sessionId,
    token: snapshot.item.token,
    revision: snapshot.item.revision,
    rating,
  });
}

const TODO_SETTINGS = ['todoOrigin', 'todoStart', 'todoAdjustment', 'readingPendingGrade', 'todoStartUnavailable'];
function cardFull(db, id) {
  return {
    priority: db.query('SELECT priority FROM nodes WHERE id=?').get(id).priority,
    review: db.query('SELECT * FROM review_cards WHERE node_id=?').get(id) ?? null,
    reading: db.query('SELECT * FROM reading_state WHERE node_id=?').get(id) ?? null,
    settings: Object.fromEntries(TODO_SETTINGS.map(key => [key, db.getSetting(`${key}:${id}`) ?? null])),
    reviewLog: db.query('SELECT * FROM review_log WHERE node_id=? ORDER BY rowid').all(id),
    readingLog: db.query('SELECT * FROM reading_log WHERE node_id=? ORDER BY rowid').all(id),
  };
}
function cardSemantic(db, id) {
  const full = cardFull(db, id);
  return {
    priority: full.priority,
    review:
      full.review && {
        enabled: full.review.enabled,
        due_at: full.review.due_at,
        stage: full.review.stage,
        state: full.review.state,
        algorithm_version: full.review.algorithm_version,
        review_deck_id: full.review.review_deck_id,
      },
    reading:
      full.reading && {
        enabled: full.reading.enabled,
        due_at: full.reading.due_at,
        interval_ms: full.reading.interval_ms,
        reps: full.reading.reps,
        last_read_at: full.reading.last_read_at,
        reading_position: full.reading.reading_position,
      },
    settings: full.settings,
    reviewLog: full.reviewLog,
    readingLog: full.readingLog,
  };
}
function snapshot(db, ids) {
  return {
    cards: Object.fromEntries(ids.map(id => [id, cardFull(db, id)])),
    operations: db.query('SELECT * FROM study_operations ORDER BY rowid').all(),
  };
}
function semanticSnapshot(db, ids) {
  return Object.fromEntries(ids.map(id => [id, cardSemantic(db, id)]));
}
function opCount(db) {
  return db.query('SELECT COUNT(*) n FROM study_operations').get().n;
}
function newOperations(db, before) {
  const seen = new Set(before.operations.map(row => row.event_id));
  return db
    .query('SELECT * FROM study_operations ORDER BY rowid')
    .all()
    .filter(row => !seen.has(row.event_id))
    .map(row => ({ row, after: JSON.parse(row.after_state) }));
}

test('批量加入复习取消：逐卡与提交前检查，抛错整批回滚状态、历史与待办起点，重试及去重正确', { timeout: 30000 }, async () => {
  const db = repo();
  let now = base;
  try {
    const service = await serviceOf(db, () => now, { newCardWaitDays: 0 });
    const folder = db.create({ kind: 'folder', title: '批量加入取消' }).node;
    const custom = db.zones.createContainer('review', '取消自定义牌组');
    await service.hierarchyChanged();

    const fresh1 = cloze(db, service, folder.id, '新卡1');
    const fresh2 = cloze(db, service, folder.id, '新卡2');
    const paused1 = cloze(db, service, folder.id, '暂停保留卡');
    service.setPriority(paused1.id, 8);
    db.zones.moveCards('review', [paused1.id], custom);
    service.setEnabled(paused1.id, true);
    let open = service.start();
    assert.equal(open.item?.id, paused1.id);
    grade(service, open, 4);
    now += 1000;
    service.setEnabled(paused1.id, false);

    const paused2 = cloze(db, service, folder.id, '暂停重置卡');
    service.setPriority(paused2.id, 0);
    service.setEnabled(paused2.id, true);
    open = service.start();
    assert.equal(open.item?.id, paused2.id);
    grade(service, open, 4);
    now += 1000;
    service.setEnabled(paused2.id, false);

    const ids = [fresh1.id, paused1.id, fresh2.id, paused2.id];
    const decisions = { [paused1.id]: 'preserve', [paused2.id]: 'new' };
    const before = snapshot(db, ids);
    const semanticBefore = semanticSnapshot(db, ids);
    const startOps = before.operations.length;

    // 首卡写入后、第二卡写入前取消：检查须看到首卡已在事务内写入，随后整批回滚。
    const midChecks = [];
    assert.throws(
      () =>
        service.setEnabledBatch(ids, true, decisions, committing => {
          assert.notEqual(committing, true, '首卡中止后不应进入提交检查');
          const written = opCount(db) - startOps;
          midChecks.push(written);
          if (written === 1) throw Error('cancel-after-first');
        }),
      /cancel-after-first/,
    );
    assert.deepEqual(midChecks, [0, 0, 1], '规划与首卡写入前均检查，首卡写入后再次检查');
    assert.deepEqual(snapshot(db, ids), before, '中止后状态、历史、待办起点均回滚');

    // 整批已写入但提交前取消：仍须整体回滚。
    let commitChecks = 0;
    assert.throws(
      () =>
        service.setEnabledBatch(ids, true, decisions, committing => {
          if (committing !== true) return;
          commitChecks++;
          assert.equal(opCount(db) - startOps, 5, '提交前检查须看到整批写入（重置卡含两条记录）');
          throw Error('cancel-before-commit');
        }),
      /cancel-before-commit/,
    );
    assert.equal(commitChecks, 1);
    assert.deepEqual(snapshot(db, ids), before, '提交前中止同样整批回滚');

    // 重试成功：重复 id 去重，按唯一卡逐张检查，最后提交前检查一次。
    const sequence = [];
    const changes = service.setEnabledBatch([...ids, fresh1.id], true, decisions, committing => {
      const written = opCount(db) - startOps;
      sequence.push([committing === true ? 'commit' : 'card', written]);
    });
    assert.deepEqual(sequence, [
      ['card', 0],
      ['card', 0],
      ['card', 1],
      ['card', 2],
      ['card', 3],
      ['commit', 5],
    ]);
    assert.deepEqual(
      changes.map(change => change.id),
      ids,
    );

    const after = snapshot(db, ids);
    const added = newOperations(db, before);
    assert.equal(added.length, 5);
    const batch = added[0].after.batch;
    assert.ok(batch?.id);
    assert.equal(batch.size, 4);
    for (const { after: data } of added) {
      assert.deepEqual(data.batch, batch, '整批共用同一批次与原始规模');
      assert.equal(JSON.parse(data.details).groupId, batch.id);
    }
    const resetOps = added.filter(({ after: data }) => JSON.parse(data.details).operation === 'reset-review-data');
    const enrollResetOps = added.filter(({ after: data }) => {
      const details = JSON.parse(data.details);
      return details.operation === 'enroll-review' && details.reset === true;
    });
    assert.equal(resetOps.length, 1);
    assert.equal(enrollResetOps.length, 1);
    assert.equal(
      JSON.parse(resetOps[0].after.details).groupId,
      JSON.parse(enrollResetOps[0].after.details).groupId,
      '重置与再次加入关联同一次操作',
    );

    for (const id of [fresh1.id, fresh2.id]) {
      const state = after.cards[id];
      assert.equal(Number(state.review.enabled), 1);
      assert.equal(Number(state.reading.enabled), 0);
      assert.equal(JSON.parse(state.review.state).lastReviewAt, null);
      assert.deepEqual(state.settings.todoStart, before.cards[id].settings.todoStart, '待办起点不变');
      assert.deepEqual(state.readingLog, before.cards[id].readingLog, '待办历史不变');
    }

    const kept = after.cards[paused1.id];
    assert.equal(Number(kept.review.enabled), 1);
    assert.equal(Number(kept.reading.enabled), 0);
    assert.equal(kept.review.state, before.cards[paused1.id].review.state, '保留原 FSRS 状态');
    assert.equal(Number(kept.review.due_at), Number(before.cards[paused1.id].review.due_at), '保留原到期');
    assert.equal(kept.review.review_deck_id, custom, '牌组位置不动');
    assert.equal(kept.priority, 8);
    assert.deepEqual(kept.reviewLog, before.cards[paused1.id].reviewLog, '历史复习记录不变');
    assert.equal(kept.settings.todoStart, before.cards[paused1.id].settings.todoStart, '待办起点不变');
    assert.deepEqual(kept.readingLog, before.cards[paused1.id].readingLog, '待办历史不变');

    const reset = after.cards[paused2.id];
    assert.equal(Number(reset.review.enabled), 1);
    assert.equal(Number(reset.reading.enabled), 0);
    const resetState = JSON.parse(reset.review.state);
    assert.equal(resetState.lastReviewAt, null);
    assert.equal(Number(resetState.reps), 0);
    assert.equal(Number(resetState.stability || 0), 0);
    assert.equal(Number(reset.review.stage), 0);
    assert.equal(Number(reset.review.due_at), now);
    assert.equal(reset.review.review_deck_id, before.cards[paused2.id].review.review_deck_id);
    assert.equal(reset.priority, 0);
    assert.deepEqual(reset.reviewLog, before.cards[paused2.id].reviewLog, '重置保留历史复习记录');
    assert.equal(reset.settings.todoStart, before.cards[paused2.id].settings.todoStart, '待办起点不变');
    assert.deepEqual(reset.readingLog, before.cards[paused2.id].readingLog, '待办历史不变');

    service.restoreEnabledBatch(changes);
    assert.deepEqual(semanticSnapshot(db, ids), semanticBefore, '撤销一次恢复整批各自原状');
  } finally {
    db.close();
  }
});

test('批量待办暂停取消：待办起点、阅读进度、历史与排程整批回滚，重试成功并可撤销', { timeout: 30000 }, async () => {
  const root = mkdtempSync(join(os.tmpdir(), 'kn-enroll-pause-'));
  roots.push(root);
  const db = (await openLibraryV48(join(root, 'test'), join(root, 'backup'), base)).repository;
  let now = base;
  try {
    const service = await serviceOf(db, () => now, { newCardWaitDays: 7 });
    const folder = db.create({ kind: 'folder', title: '批量暂停取消' }).node;
    const custom = db.zones.createContainer('review', '暂停自定义牌组');
    await service.hierarchyChanged();

    const c1 = cloze(db, service, folder.id, '暂停卡1');
    service.setPriority(c1.id, 8);
    db.zones.moveCards('review', [c1.id], custom);
    now = Number(db.query('SELECT due_at FROM reading_state WHERE node_id=?').get(c1.id).due_at);
    for (let i = 0; i < 2; i++) {
      const p = service.startDeck(folder.id, 'reading');
      assert.equal(p.item?.id, c1.id);
      service.grade({
        sessionId: p.sessionId,
        token: p.item.token,
        revision: p.item.revision,
        action: 'read',
      });
      now = Number(db.query('SELECT due_at FROM reading_state WHERE node_id=?').get(c1.id).due_at);
    }
    service.setEnabled(c1.id, true);
    let open = service.start();
    assert.equal(open.item?.id, c1.id);
    grade(service, open, 4);

    const c2 = cloze(db, service, folder.id, '暂停卡2');
    service.setPriority(c2.id, 0);
    service.setEnabled(c2.id, true);
    open = service.start();
    assert.equal(open.item?.id, c2.id);
    grade(service, open, 4);

    now += 60000;
    const ids = [c1.id, c2.id];
    const before = snapshot(db, ids);
    const semanticBefore = semanticSnapshot(db, ids);
    const startOps = before.operations.length;
    const expectedDue = studyDay(now, 4, 7);
    assert.notEqual(Number(before.cards[c1.id].reading.due_at), expectedDue, '暂停前待办起点与暂停到期不同');
    assert.ok(Number(before.cards[c1.id].reading.reps) > 0, '暂停前保留待办阅读进度');

    const midChecks = [];
    assert.throws(
      () =>
        service.setEnabledBatch(ids, false, undefined, committing => {
          assert.notEqual(committing, true, '首卡中止后不应进入提交检查');
          const written = opCount(db) - startOps;
          midChecks.push(written);
          if (written === 1) throw Error('cancel-pause');
        }),
      /cancel-pause/,
    );
    assert.deepEqual(midChecks, [0, 0, 1]);
    assert.deepEqual(snapshot(db, ids), before, '中止后待办起点、阅读进度、历史与排程均回滚');

    let commitChecks = 0;
    assert.throws(
      () =>
        service.setEnabledBatch(ids, false, undefined, committing => {
          if (committing !== true) return;
          commitChecks++;
          assert.equal(opCount(db) - startOps, 2);
          assert.equal(
            Number(db.query('SELECT enabled FROM reading_state WHERE node_id=?').get(c1.id).enabled),
            1,
            '提交前检查须看到首卡已暂停',
          );
          throw Error('cancel-pause-commit');
        }),
      /cancel-pause-commit/,
    );
    assert.equal(commitChecks, 1);
    assert.deepEqual(snapshot(db, ids), before, '提交前中止同样整批回滚');

    const sequence = [];
    const changes = service.setEnabledBatch(ids, false, undefined, committing => {
      sequence.push([committing === true ? 'commit' : 'card', opCount(db) - startOps]);
    });
    assert.deepEqual(sequence, [
      ['card', 0],
      ['card', 0],
      ['card', 1],
      ['commit', 2],
    ]);
    assert.deepEqual(
      changes.map(change => change.id),
      ids,
    );

    const after = snapshot(db, ids);
    const added = newOperations(db, before);
    assert.equal(added.length, 2);
    const batch = added[0].after.batch;
    assert.ok(batch?.id);
    assert.equal(batch.size, 2);
    for (const { after: data } of added) {
      assert.deepEqual(data.batch, batch);
      const details = JSON.parse(data.details);
      assert.equal(details.operation, 'pause-todo');
      assert.equal(details.groupId, batch.id);
    }
    for (const id of ids) {
      const state = after.cards[id];
      assert.equal(Number(state.review.enabled), 0, '退出复习');
      assert.equal(Number(state.reading.enabled), 1, '进入待办');
      assert.equal(Number(state.reading.due_at), expectedDue, '按当前等待日重置待办起点');
      assert.equal(Number(state.reading.interval_ms), 0);
      assert.equal(Number(state.reading.reps), 0);
      assert.equal(state.reading.last_read_at, null);
      assert.equal(state.settings.todoOrigin?.paused, true, '记录暂停来源');
      assert.deepEqual(state.settings.todoStart, before.cards[id].settings.todoStart, '首建待办起点不因暂停改写');
      assert.equal(state.review.state, before.cards[id].review.state, '保留 FSRS 记忆');
      assert.equal(Number(state.review.due_at), Number(before.cards[id].review.due_at));
      assert.equal(state.review.review_deck_id, before.cards[id].review.review_deck_id);
      assert.equal(state.priority, before.cards[id].priority);
      assert.deepEqual(state.reviewLog, before.cards[id].reviewLog);
      assert.deepEqual(state.readingLog, before.cards[id].readingLog);
    }

    service.restoreEnabledBatch(changes, true);
    assert.deepEqual(semanticSnapshot(db, ids), semanticBefore, '一次撤销恢复暂停前状态与待办起点');
  } finally {
    db.close();
  }
});

test('批量启停去重并跳过未变卡：重复 id 只检查与写入一次，已处目标状态的卡不生成事件', async () => {
  const db = repo();
  let now = base;
  try {
    const service = await serviceOf(db, () => now, { newCardWaitDays: 0 });
    const folder = db.create({ kind: 'folder', title: '去重跳过' }).node;
    await service.hierarchyChanged();
    const a = cloze(db, service, folder.id, '待启用A');
    const b = cloze(db, service, folder.id, '待启用B');
    const done = cloze(db, service, folder.id, '已在复习');
    const idle = cloze(db, service, folder.id, '保持停用');
    service.setEnabled(done.id, true);

    const ids = [a.id, done.id, b.id, idle.id];
    const before = snapshot(db, ids);
    const startOps = before.operations.length;
    const enableChecks = [];
    const changes = service.setEnabledBatch([a.id, done.id, b.id, a.id], true, undefined, committing => {
      enableChecks.push([committing === true ? 'commit' : 'card', opCount(db) - startOps]);
    });
    assert.deepEqual(enableChecks, [
      ['card', 0],
      ['card', 0],
      ['card', 1],
      ['card', 1],
      ['commit', 2],
    ]);
    assert.deepEqual(
      changes.map(change => change.id),
      [a.id, b.id],
      '重复 id 去重，未变卡跳过',
    );

    const afterEnable = snapshot(db, ids);
    const added = newOperations(db, before);
    assert.equal(added.length, 2);
    const batch = added[0].after.batch;
    assert.ok(batch?.id);
    assert.equal(batch.size, 2, '批次规模只统计实际变更卡');
    for (const { row, after: data } of added) {
      assert.deepEqual(data.batch, batch);
      const details = JSON.parse(data.details);
      assert.equal(details.operation, 'enroll-review');
      assert.equal(details.groupId, batch.id);
      assert.notEqual(row.node_id, done.id);
    }
    assert.equal(
      added.filter(({ row }) => row.node_id === a.id).length,
      1,
      '重复 id 只生成一条事件',
    );
    assert.deepEqual(afterEnable.cards[done.id], before.cards[done.id], '已启用卡完全不动');
    assert.deepEqual(afterEnable.cards[idle.id], before.cards[idle.id], '未选卡完全不动');
    for (const id of [a.id, b.id]) {
      assert.equal(Number(afterEnable.cards[id].review.enabled), 1);
      assert.equal(Number(afterEnable.cards[id].reading.enabled), 0);
    }

    const beforeDisable = snapshot(db, ids);
    const disableStartOps = beforeDisable.operations.length;
    const disableChecks = [];
    const disableChanges = service.setEnabledBatch([a.id, idle.id, a.id], false, undefined, committing => {
      disableChecks.push([committing === true ? 'commit' : 'card', opCount(db) - disableStartOps]);
    });
    assert.deepEqual(disableChecks, [
      ['card', 0],
      ['card', 0],
      ['card', 1],
      ['commit', 1],
    ]);
    assert.deepEqual(
      disableChanges.map(change => change.id),
      [a.id],
      '已停用卡跳过，重复 id 去重',
    );

    const afterDisable = snapshot(db, ids);
    const paused = newOperations(db, beforeDisable);
    assert.equal(paused.length, 1);
    assert.equal(paused[0].row.node_id, a.id);
    assert.equal(JSON.parse(paused[0].after.details).operation, 'pause-todo');
    assert.equal(paused[0].after.batch.size, 1);
    assert.deepEqual(afterDisable.cards[idle.id], beforeDisable.cards[idle.id], '已停用卡不生成事件也不改动');
    assert.deepEqual(afterDisable.cards[done.id], beforeDisable.cards[done.id], '未选卡不动');
    assert.equal(Number(afterDisable.cards[a.id].review.enabled), 0);
    assert.equal(Number(afterDisable.cards[a.id].reading.enabled), 1);
  } finally {
    db.close();
  }
});
