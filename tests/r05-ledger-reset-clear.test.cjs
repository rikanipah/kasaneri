const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync } = require('node:fs');
const os = require('node:os');
const { join } = require('node:path');
const {
  Repository,
  StudyService,
  DEFAULT_SETTINGS,
  createUndoStack,
} = require('../dist/storage-test.cjs');

DEFAULT_SETTINGS.learnAheadMinutes = 0;
DEFAULT_SETTINGS.directoryDispersion = false;
DEFAULT_SETTINGS.learningStepFuzz = false;
DEFAULT_SETTINGS.reviewFuzz = false;

const parent = os.tmpdir();
mkdirSync(parent, { recursive: true });
const base = Date.now() + 60000;

function repo() {
  return new Repository(mkdtempSync(join(parent, 'r05-')));
}
function folder(db, title = '资料') {
  return db.create({ kind: 'folder', title }).node;
}
function ready(db, service, parentId, kind = 'cloze', title = '卡', content = '问题', answer = '答案') {
  const node = db.create({ parentId, kind, title }).node;
  db.save({ id: node.id, revision: 0, content, answer: kind === 'cloze' ? answer : '' });
  service.register(node.id);
  if (kind === 'cloze' && content.trim() && answer.trim()) service.setEnabled(node.id, true);
  service.invalidate();
  return db.getNode(node.id);
}
function grade(service, snapshot, rating) {
  return service.grade({ sessionId: snapshot.sessionId, token: snapshot.item.token, revision: snapshot.item.revision, rating });
}
function read(service, snapshot, action) {
  return service.grade({ sessionId: snapshot.sessionId, token: snapshot.item.token, revision: snapshot.item.revision, action });
}
const row = (db, sql, ...args) => db.query(sql).get(...args);
const count = (db, table, id) => Number(row(db, `SELECT count(*) n FROM ${table} WHERE node_id=?`, id).n);
const clearRows = (db, id) => db.query("SELECT * FROM study_operations WHERE node_id=? AND session_id='study-clear-v1'").all(id);

test('四账本对账：复习、待办、操作与清除记录各自归属，总记录四类合计', async () => {
  const db = repo();
  const now = base;
  try {
    const service = await StudyService.create(db, () => now), deck = folder(db);
    await service.hierarchyChanged();
    const card = ready(db, service, deck.id);
    grade(service, service.start(), 3);
    service.stop();
    const todo = ready(db, service, deck.id, 'topic', '主题卡');
    const session = service.startDeck(deck.id, 'reading');
    read(service, session, 'read');
    service.stop();

    const before = service.cardInfo({ id: card.id });
    const kinds = before.history.map(entry => entry.kind);
    assert.ok(kinds.includes('review'), '复习记录在账');
    assert.ok(kinds.includes('event'), '操作记录在账');
    const ledgerOps = Number(
      row(
        db,
        `SELECT count(*) n FROM study_operations WHERE node_id=? AND session_id='sync-schedule-v1'
         AND json_extract(json_extract(after_state,'$.details'),'$.action') IN ('queue','tags')`,
        card.id,
      ).n,
    );
    assert.equal(
      before.total,
      count(db, 'review_log', card.id) + count(db, 'reading_log', card.id) + ledgerOps + clearRows(db, card.id).length,
      '总记录四类合计',
    );
    const todoInfo = service.cardInfo({ id: todo.id });
    assert.ok(todoInfo.history.some(entry => entry.kind === 'todo'), '待办记录在账');

    service.clearMemoryHistory(card.id);
    const after = service.cardInfo({ id: card.id });
    assert.ok(after.history.some(entry => entry.kind === 'clear'), '清除记录在账');
    assert.equal(after.history.filter(entry => entry.kind === 'review').length, 0, '清除后复习记录归零');
  } finally {
    db.close();
  }
});

test('独立重置复习：只初始化 FSRS，身份、牌组、优先度、待办开关与历史全部保留', async () => {
  const db = repo();
  let now = base;
  try {
    const service = await StudyService.create(db, () => now), deck = folder(db);
    await service.hierarchyChanged();
    const card = ready(db, service, deck.id);
    service.setPriority(card.id, 9);
    grade(service, service.start(), 3);
    service.stop();
    const before = row(db, 'SELECT * FROM review_cards WHERE node_id=?', card.id);
    const historyBefore = count(db, 'review_log', card.id);
    const deckBefore = before.review_deck_id;
    now++;
    const change = service.resetMemory(card.id);
    const after = row(db, 'SELECT * FROM review_cards WHERE node_id=?', card.id);
    assert.equal(after.stage, 0, 'FSRS 归零');
    assert.equal(JSON.parse(after.state).reps, 0);
    assert.equal(after.review_deck_id, deckBefore, '牌组保留');
    assert.equal(row(db, 'SELECT priority FROM nodes WHERE id=?', card.id).priority, 9, '优先度保留');
    assert.equal(count(db, 'review_log', card.id), historyBefore, '复习历史保留');
    assert.equal(row(db, 'SELECT enabled FROM reading_state WHERE node_id=?', card.id).enabled, 0, '待办开关保留');
    const ops = db.query("SELECT after_state FROM study_operations WHERE node_id=? AND session_id='sync-schedule-v1'").all(card.id);
    const last = JSON.parse(String(ops.at(-1).after_state));
    assert.equal(JSON.parse(last.details).operation, 'reset-review-data');
    service.restoreEnabledBatch([change]);
    const restored = row(db, 'SELECT state,due_at FROM review_cards WHERE node_id=?', card.id);
    assert.equal(restored.state, before.state, '一次撤销回到原状态');
    assert.equal(restored.due_at, before.due_at);
  } finally {
    db.close();
  }
});

test('独立重置待办：解除完成、待办历史保留、优先度保留、复习状态不动', async () => {
  const db = repo();
  let now = base;
  try {
    const service = await StudyService.create(db, () => now), deck = folder(db);
    await service.hierarchyChanged();
    const card = ready(db, service, deck.id, 'topic', '主题卡');
    service.setPriority(card.id, 9);
    const session = service.startDeck(deck.id, 'reading');
    read(service, session, 'dismiss');
    service.stop();
    const todoBefore = count(db, 'reading_log', card.id);
    assert.ok(todoBefore > 0);
    now++;
    service.resetTodo(card.id);
    const state = row(db, 'SELECT * FROM reading_state WHERE node_id=?', card.id);
    assert.equal(state.reps, 0);
    assert.equal(state.interval_ms, 0);
    assert.equal(state.last_read_at, null);
    assert.equal(state.enabled, 1, '普通待办重新排队');
    assert.equal(count(db, 'reading_log', card.id), todoBefore, '待办历史保留');
    assert.equal(row(db, 'SELECT priority FROM nodes WHERE id=?', card.id).priority, 9, '优先度保留');
  } finally {
    db.close();
  }
});

test('清除：三类历史清空、只留一条无快照清除记录、优先度 5、leech 标签清除，连清两次只留最后一条', async () => {
  const db = repo();
  let now = base;
  try {
    const service = await StudyService.create(db, () => now), deck = folder(db);
    await service.hierarchyChanged();
    const card = ready(db, service, deck.id);
    service.setPriority(card.id, 9);
    grade(service, service.start(), 1);
    service.stop();
    db.query("INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?,'leech')").run(card.id);
    db.query("INSERT INTO reading_log(event_id,node_id,reviewed_at,action,before_state,after_state,undone_at) VALUES(?,?,?,?,?,?,NULL)")
      .run('log-' + card.id, card.id, now, 'read', '{}', '{}');
    now++;
    service.clearMemoryHistory(card.id);
    assert.equal(count(db, 'review_log', card.id), 0);
    assert.equal(count(db, 'reading_log', card.id), 0);
    assert.equal(db.query("SELECT 1 FROM node_tags WHERE node_id=? AND tag='leech'").get(card.id), undefined);
    assert.equal(row(db, 'SELECT priority FROM nodes WHERE id=?', card.id).priority, 5);
    const cleared = clearRows(db, card.id);
    assert.equal(cleared.length, 1, '只留一条清除记录');
    assert.equal(String(cleared[0].before_state), '{}', '不塞旧快照');
    assert.equal(JSON.parse(String(cleared[0].after_state)).schedule, undefined, '清除记录不带排程快照');
    now++;
    service.clearMemoryHistory(card.id);
    assert.equal(clearRows(db, card.id).length, 1, '连清两次只留最后一条');
  } finally {
    db.close();
  }
});

test('按原状态核对：待办暂停卡清除后留在待办；留存判断卡片三条路径全部拒绝', async () => {
  const db = repo();
  const now = base;
  try {
    const service = await StudyService.create(db, () => now), deck = folder(db);
    await service.hierarchyChanged();
    const paused = ready(db, service, deck.id);
    service.setEnabled(paused.id, false);
    service.clearMemoryHistory(paused.id);
    const review = row(db, 'SELECT enabled,stage FROM review_cards WHERE node_id=?', paused.id);
    assert.equal(review.enabled, 0, '暂停卡清除后仍暂停');
    assert.equal(review.stage, 0);
    assert.equal(row(db, 'SELECT enabled FROM reading_state WHERE node_id=?', paused.id).enabled, 1, '转普通新待办');

    const held = ready(db, service, deck.id, 'cloze', '留存卡');
    service.setHold(held.id, true);
    assert.throws(() => service.resetMemory(held.id), /留存判断/);
    assert.throws(() => service.resetTodo(held.id), /留存判断/);
    assert.throws(() => service.clearMemoryHistory(held.id), /留存判断/);
  } finally {
    db.close();
  }
});

test('重置→清除→撤销：持清除前快照的旧请求以清除错误拒绝，重开库后依旧拒绝', async () => {
  const dir = mkdtempSync(join(parent, 'r05-watermark-'));
  let db = new Repository(dir);
  const now = base;
  let stale, cardId;
  try {
    const service = await StudyService.create(db, () => now), deck = folder(db);
    await service.hierarchyChanged();
    const card = ready(db, service, deck.id);
    cardId = card.id;
    grade(service, service.start(), 3);
    service.stop();
    stale = service.resetMemory(card.id);
    service.clearMemoryHistory(card.id);
    assert.throws(() => service.restoreEnabledBatch([stale]), /已清除算法数据/);
    assert.equal(count(db, 'review_log', card.id), 0, '旧请求不得复活历史');
  } finally {
    db.close();
  }
  db = new Repository(dir);
  try {
    const service = await StudyService.create(db, () => now);
    assert.throws(() => service.restoreEnabledBatch([stale]), /已清除算法数据/);
    assert.equal(count(db, 'review_log', cardId), 0);
  } finally {
    db.close();
  }
});

test('100 张中 3 张外部变更：准确报 3、整批零写入、外部变更被保留', async () => {
  const db = repo();
  const now = base;
  try {
    const service = await StudyService.create(db, () => now), deck = folder(db);
    await service.hierarchyChanged();
    const cards = [];
    for (let index = 0; index < 100; index++) cards.push(ready(db, service, deck.id, 'cloze', '卡' + index));
    const ids = cards.map(card => card.id);
    const batch = service.setEnabledBatch(ids, false);
    assert.equal(batch.length, 100);

    const changed = ids.slice(0, 3);
    for (const id of changed) db.query('UPDATE review_cards SET due_at=? WHERE node_id=?').run(now + 86400000, id);

    const snapshot = () =>
      ['review_cards', 'reading_state', 'review_log', 'reading_log', 'study_operations'].map(table =>
        db.query(`SELECT * FROM ${table} ORDER BY rowid`).all(),
      );
    const before = snapshot();
    let conflictCount = -1;
    assert.throws(
      () => service.restoreEnabledBatch(batch),
      error => {
        conflictCount = error.conflictCount;
        return /排程已变化/.test(error.message);
      },
    );
    assert.equal(conflictCount, 3, '准确报告 3 张冲突');
    assert.deepEqual(snapshot(), before, '整批零写入');
    for (const id of changed)
      assert.equal(row(db, 'SELECT due_at FROM review_cards WHERE node_id=?', id).due_at, now + 86400000, '外部变更被保留');
  } finally {
    db.close();
  }
});

test('批量去重：20 个重复编号只写 10 张', async () => {
  const db = repo();
  const now = base;
  try {
    const service = await StudyService.create(db, () => now), deck = folder(db);
    await service.hierarchyChanged();
    const cards = [];
    for (let index = 0; index < 10; index++) cards.push(ready(db, service, deck.id, 'cloze', '卡' + index));
    const ids = cards.map(card => card.id);
    const duplicated = ids.flatMap(id => [id, id]);
    assert.equal(duplicated.length, 20);
    const batch = service.setEnabledBatch(duplicated, false);
    assert.equal(batch.length, 10, '按卡去重');
    assert.equal(new Set(batch.map(change => change.id)).size, 10);
  } finally {
    db.close();
  }
});

test('多窗撤销失效：dropCard 按卡片移除全部撤销项，其他卡片保留', () => {
  const stack = createUndoStack();
  const entry = cardId => ({ cardId, run: async () => {} });
  stack.push(entry('a'));
  stack.push({ text: { id: 'a' }, run: async () => {} });
  stack.push(entry('b'));
  assert.equal(stack.size(), 3);
  assert.equal(stack.dropCard('a'), 2, '含文本撤销项一并失效');
  assert.equal(stack.size(), 1);
  assert.equal(stack.latest().cardId, 'b');
});

test('置尾不写记录；加入复习并重置产生两条同批次记录', async () => {
  const db = repo();
  const now = base;
  try {
    const service = await StudyService.create(db, () => now), deck = folder(db);
    await service.hierarchyChanged();
    const card = ready(db, service, deck.id, 'topic', '主题卡');
    const session = service.startDeck(deck.id, 'reading');
    read(service, session, 'soon');
    service.stop();
    assert.equal(count(db, 'reading_log', card.id), 0, '置尾不写记录');

    const cloze = ready(db, service, deck.id, 'cloze', '检测卡');
    const review = service.start(null, 'cards');
    assert.equal(review.item.id, cloze.id);
    grade(service, review, 4);
    service.stop('cards');
    service.setEnabled(cloze.id, false);
    const opsBefore = db.query("SELECT count(*) n FROM study_operations WHERE node_id=? AND session_id='sync-schedule-v1'").get(cloze.id).n;
    service.setEnabled(cloze.id, true, 'new');
    const ops = db
      .query("SELECT after_state FROM study_operations WHERE node_id=? AND session_id='sync-schedule-v1' ORDER BY rowid")
      .all(cloze.id)
      .slice(opsBefore)
      .map(entry => JSON.parse(JSON.parse(String(entry.after_state)).details));
    assert.equal(ops.length, 2, '重置并加入写两条记录');
    assert.deepEqual(ops.map(detail => detail.category).sort(), ['operation', 'review']);
    assert.equal(ops[0].groupId, ops[1].groupId, '共享同一操作批次');
  } finally {
    db.close();
  }
});

test('v3：清除后的新评价可撤销，回到清除后评价前的状态且不复活清除前历史', async () => {
  const db = repo();
  const now = base;
  try {
    const service = await StudyService.create(db, () => now), deck = folder(db);
    await service.hierarchyChanged();
    const card = ready(db, service, deck.id);
    grade(service, service.start(), 3);
    service.stop();
    assert.ok(count(db, 'review_log', card.id) > 0, '清除前有复习记录');

    service.clearMemoryHistory(card.id);
    assert.equal(count(db, 'review_log', card.id), 0, '清除后复习记录归零');
    const cleared = row(db, 'SELECT state,due_at,stage FROM review_cards WHERE node_id=?', card.id);

    grade(service, service.start(), 3);
    assert.equal(count(db, 'review_log', card.id), 1, '清除后新评价写入一条记录');
    service.undo();
    const after = row(db, 'SELECT state,due_at,stage FROM review_cards WHERE node_id=?', card.id);
    assert.equal(after.state, cleared.state, '撤销回到清除后评价前的状态');
    assert.equal(after.due_at, cleared.due_at);
    assert.equal(after.stage, cleared.stage);
    assert.equal(count(db, 'review_log', card.id), 1, '撤销不越过清除水位带回清除前历史');
    assert.equal(clearRows(db, card.id).length, 1, '清除记录仍在');
  } finally {
    db.close();
  }
});

test('v3：清除后的新暂停可撤销，暂停回退只回到清除后的暂停前状态', async () => {
  const db = repo();
  const now = base;
  try {
    const service = await StudyService.create(db, () => now), deck = folder(db);
    await service.hierarchyChanged();
    const card = ready(db, service, deck.id);
    service.clearMemoryHistory(card.id);
    const session = service.start();
    const { change } = service.pauseActive({
      sessionId: session.sessionId,
      token: session.item.token,
      revision: session.item.revision,
    });
    assert.ok(change && change.eventId, '暂停操作带操作事件身份');
    assert.equal(row(db, 'SELECT enabled FROM review_cards WHERE node_id=?', card.id).enabled, 0, '已暂停');
    service.undoPause(change, session.sessionId);
    assert.equal(row(db, 'SELECT enabled FROM review_cards WHERE node_id=?', card.id).enabled, 1, '撤销暂停回到清除后状态');
    assert.equal(row(db, 'SELECT enabled FROM reading_state WHERE node_id=?', card.id).enabled, 0, '不恢复清除前待办状态');
  } finally {
    db.close();
  }
});

test('v3：清除后的新搁置可撤销，搁置回退只回到清除后的搁置前状态', async () => {
  const db = repo();
  const now = base;
  try {
    const service = await StudyService.create(db, () => now), deck = folder(db);
    await service.hierarchyChanged();
    const card = ready(db, service, deck.id);
    service.clearMemoryHistory(card.id);
    const session = service.start();
    const { change } = service.buryActive({
      sessionId: session.sessionId,
      token: session.item.token,
      revision: session.item.revision,
    });
    assert.ok(change && change.eventId, '搁置操作带操作事件身份');
    assert.ok(db.query("SELECT 1 FROM node_tags WHERE node_id=? AND tag='buried'").get(card.id), '已搁置');
    service.undoBury(change, session.sessionId);
    assert.equal(db.query("SELECT 1 FROM node_tags WHERE node_id=? AND tag='buried'").get(card.id), undefined, '撤销搁置');
    assert.equal(row(db, 'SELECT buried_until FROM review_cards WHERE node_id=?', card.id).buried_until, 0);
  } finally {
    db.close();
  }
});

test('v3：清除后的新批量启停可批量恢复；再次撤销与乱序不复活旧数据', async () => {
  const db = repo();
  const now = base;
  try {
    const service = await StudyService.create(db, () => now), deck = folder(db);
    await service.hierarchyChanged();
    const card = ready(db, service, deck.id);
    service.clearMemoryHistory(card.id);
    const batch = service.setEnabledBatch([card.id], false);
    assert.equal(batch.length, 1);
    assert.ok(batch[0].eventId, '批量变更带操作事件身份');
    assert.equal(row(db, 'SELECT enabled FROM review_cards WHERE node_id=?', card.id).enabled, 0);

    service.restoreEnabledBatch(batch);
    assert.equal(row(db, 'SELECT enabled FROM review_cards WHERE node_id=?', card.id).enabled, 1, '批量恢复成功');
    const restored = db.query('SELECT * FROM review_cards WHERE node_id=?').get(card.id);
    assert.throws(() => service.restoreEnabledBatch(batch), /排程已变化/, '同一变更再次撤销被冲突拒绝');
    assert.deepEqual(db.query('SELECT * FROM review_cards WHERE node_id=?').get(card.id), restored, '重复撤销不复活旧数据');
  } finally {
    db.close();
  }
});

test('v3：清除之前的旧暂停/旧搁置/旧评价请求一律以清除错误拒绝', async () => {
  const db = repo();
  const now = base;
  try {
    const service = await StudyService.create(db, () => now), deck = folder(db);
    await service.hierarchyChanged();
    for (const title of ['暂停卡', '搁置卡', '评价卡']) ready(db, service, deck.id, 'cloze', title);

    const s1 = service.start();
    const pausedCard = s1.item.id;
    const paused = service.pauseActive({
      sessionId: s1.sessionId,
      token: s1.item.token,
      revision: s1.item.revision,
    }).change;
    service.stop();

    const s2 = service.start();
    const buriedCard = s2.item.id;
    const buried = service.buryActive({
      sessionId: s2.sessionId,
      token: s2.item.token,
      revision: s2.item.revision,
    }).change;
    service.stop();

    const s3 = service.start();
    const gradedCard = s3.item.id;
    const gradeEventId = s3.item.token;
    grade(service, s3, 3);
    service.stop();
    assert.ok(count(db, 'review_log', gradedCard) > 0, '清除前有复习记录');

    for (const id of [pausedCard, buriedCard, gradedCard]) service.clearMemoryHistory(id);
    assert.throws(() => service.undoPause(paused, s1.sessionId), /已清除算法数据/, '旧暂停请求被拒绝');
    assert.throws(() => service.undoBury(buried, s2.sessionId), /已清除算法数据/, '旧搁置请求被拒绝');
    assert.throws(() => service.undo(gradeEventId), /没有可撤销的复习/, '旧评价记录已随清除删除，无法撤销');
    assert.equal(count(db, 'review_log', gradedCard), 0, '旧请求不得复活历史');
    assert.equal(row(db, 'SELECT enabled FROM review_cards WHERE node_id=?', pausedCard).enabled, 0, '清除后状态未被改写');
  } finally {
    db.close();
  }
});

test('v3：批量中部分为清除前、部分为清除后的准确判定，整批零写入', async () => {
  const db = repo();
  const now = base;
  try {
    const service = await StudyService.create(db, () => now), deck = folder(db);
    await service.hierarchyChanged();
    const staleCard = ready(db, service, deck.id, 'cloze', '旧卡');
    const freshCard = ready(db, service, deck.id, 'cloze', '新卡');
    const stale = service.setEnabled(staleCard.id, false);
    service.clearMemoryHistory(staleCard.id);
    service.clearMemoryHistory(freshCard.id);
    const fresh = service.setEnabled(freshCard.id, false);
    assert.ok(stale.eventId && fresh.eventId);

    const snapshot = () =>
      ['review_cards', 'reading_state', 'study_operations'].map(table => db.query(`SELECT * FROM ${table} ORDER BY rowid`).all());
    const before = snapshot();
    let clearedCount = -1;
    assert.throws(
      () => service.restoreEnabledBatch([stale, fresh]),
      error => {
        clearedCount = error.clearedCount;
        return /已清除算法数据/.test(error.message);
      },
    );
    assert.equal(clearedCount, 1, '准确判定只有 1 张属于清除前的旧请求');
    assert.deepEqual(snapshot(), before, '整批零写入，清除后的新操作也不被误写');

    service.restoreEnabledBatch([fresh]);
    assert.equal(row(db, 'SELECT enabled FROM review_cards WHERE node_id=?', freshCard.id).enabled, 1, '清除后的新操作可单独恢复');
    assert.equal(row(db, 'SELECT enabled FROM review_cards WHERE node_id=?', staleCard.id).enabled, 0, '清除前的旧请求未被写回');
  } finally {
    db.close();
  }
});

test('v3：撤销不得越过清除水位——第二次清除后，先前的新操作同样被拒绝', async () => {
  const db = repo();
  const now = base;
  try {
    const service = await StudyService.create(db, () => now), deck = folder(db);
    await service.hierarchyChanged();
    const card = ready(db, service, deck.id);
    service.clearMemoryHistory(card.id);
    const change = service.setEnabled(card.id, false);
    service.clearMemoryHistory(card.id);
    assert.throws(() => service.restoreEnabledBatch([change]), /已清除算法数据/, '第二次清除后该操作已属清除之前');
    assert.equal(row(db, 'SELECT enabled FROM review_cards WHERE node_id=?', card.id).enabled, 0, '状态保持清除后');
  } finally {
    db.close();
  }
});

for (const scenario of ['同刻跨窗重复', '时钟回拨', '多层逆序', '暂停重放', '搁置重放', '重开恢复']) {
  test('清除后按操作身份撤销：' + scenario, async () => {
    const root = mkdtempSync(join(parent, 'clear-undo-'));
    let db = new Repository(root);
    try {
      let clock = base;
      const service = await StudyService.create(db, () => clock);
      const deck = folder(db);
      await service.hierarchyChanged();
      const { id } = ready(db, service, deck.id);
      service.clearMemoryHistory(id);
      const zero = fn => {
        const changes = () => row(db, 'SELECT total_changes() n').n;
        const previous = changes();
        assert.throws(fn, /排程已变化|已清除/);
        assert.equal(changes(), previous);
      };
      if (scenario === '暂停重放' || scenario === '搁置重放') {
        const pause = scenario === '暂停重放';
        const session = service.start();
        const input = { sessionId: session.sessionId, token: session.item.token, revision: session.item.revision };
        const { change } = pause ? service.pauseActive(input) : service.buryActive(input);
        const undo = () => pause ? service.undoPause(change, session.sessionId) : service.undoBury(change, session.sessionId);
        undo();
        zero(undo);
        return;
      }
      if (scenario === '时钟回拨') clock -= 1000;
      const first = service.setEnabled(id, false);
      const restore = change => service.restoreEnabledBatch([change]);
      if (scenario === '重开恢复') {
        db.close();
        db = new Repository(root);
        const reopened = await StudyService.create(db, () => clock);
        reopened.restoreEnabledBatch([first]);
        zero(() => reopened.restoreEnabledBatch([first]));
      } else if (scenario === '多层逆序') {
        const second = service.setEnabled(id, true);
        const third = service.setEnabled(id, false);
        zero(() => restore(first));
        restore(third);
        restore(second);
        restore(first);
      } else {
        restore(first);
        if (scenario === '同刻跨窗重复') {
          const peer = await StudyService.create(db, () => clock);
          const second = peer.setEnabled(id, false);
          assert.deepEqual(first.after, second.after);
          zero(() => restore(first));
          zero(() => restore({ ...second, eventId: undefined }));
          zero(() => restore({ ...second, before: first.after }));
          restore(second);
        }
      }
      assert.equal(row(db, 'SELECT enabled FROM review_cards WHERE node_id=?', id).enabled, 1);
    } finally {
      db.close();
      require('node:fs').rmSync(root, { recursive: true });
    }
  });
}

test('批量启停中任一卡清除时移除整条撤销项', () => {
  const stack = createUndoStack();
  stack.push({ cardId: 'c' });
  stack.push({ cardIds: ['a', 'b'] });
  assert.equal(stack.dropCard('b'), 1);
  assert.equal(stack.latest().cardId, 'c');
});

test('批量撤销核对身份、重复项和混合冲突，先验完整批次再写入', async () => {
  const db = repo();
  try {
    const s = await StudyService.create(db, () => base);
    const parent = folder(db).id;
    const ids = Array.from({ length: 4 }, (_, i) => ready(db, s, parent, 'cloze', '身份' + i).id);
    const batch = s.setEnabledBatch(ids, false);
    const changes = () => row(db, 'SELECT total_changes() AS n').n;
    const reject = (entries, conflicts, cleared = 0) => {
      const initial = changes();
      assert.throws(() => s.restoreEnabledBatch(entries), e =>
        e.conflictCount === conflicts && (e.clearedCount ?? 0) === cleared);
      assert.equal(changes(), initial);
    };
    reject([...batch, { ...batch[1], eventId: batch[0].eventId }], 1);
    reject([...batch, { ...batch[1], before: batch[1].after }], 1);
    s.setHold(ids[1], true);
    s.setHold(ids[1], false);
    reject(batch.map((entry, i) => i === 1 ? { ...entry, eventId: undefined } : entry), 1);
    s.clearMemoryHistory(ids[0]);
    s.setEnabled(ids[2], true);
    reject([...batch, batch[2]], 3, 1);
    assert.equal(s.nodeState(ids[3]).pushEnabled, true);
  } finally {
    db.close();
  }
});

test('清除后新重置与加入复习可逆序撤销，重复同事件只消费一次，旧改型不得越过清除', async () => {
  const db = repo();
  try {
    const s = await StudyService.create(db, () => base);
    const parent = folder(db).id;
    const { id } = ready(db, s, parent, 'cloze');
    const undo = s.changeKind(id, 'topic').kindChangeUndo;
    s.clearMemoryHistory(id);
    assert.throws(() => s.undoChangeKind(undo), /已清除算法数据/);
    assert.equal(db.getNode(id).kind, 'topic');
    s.changeKind(id, 'cloze');
    s.setPriority(id, 8);
    const reset = s.resetTodo(id);
    assert.ok(reset.eventId);
    const joined = s.setEnabled(id, true, 'new');
    assert.throws(() => s.restoreEnabledBatch([reset]), /排程已变化/);
    s.restoreEnabledBatch([joined, structuredClone(joined)]);
    s.restoreEnabledBatch([reset]);
    assert.equal(db.getNode(id).priority, 8);
    assert.equal(s.nodeState(id).pushEnabled, true);
    assert.throws(() => s.restoreEnabledBatch([reset]), /排程已变化/);
  } finally {
    db.close();
  }
});

test('批量撤销只允许完整原批，拒绝截断、拼接和跨批替换，无变化卡不计入', async () => {
  const db = repo();
  try {
    const s = await StudyService.create(db, () => base);
    const parent = folder(db).id;
    const ids = Array.from({ length: 5 }, (_, i) => ready(db, s, parent, 'cloze', '批次' + i).id);
    const countWrites = () => row(db, 'SELECT total_changes() AS n').n;
    const reject = changes => {
      const before = countWrites();
      assert.throws(() => s.restoreEnabledBatch(changes), /排程已变化/);
      assert.equal(countWrites(), before);
    };
    s.setEnabled(ids[3], false);
    const paused = s.setEnabledBatch(ids.slice(0, 4), false);
    assert.equal(paused.length, 3);
    const other = s.setEnabledBatch([ids[4]], false);
    reject(paused.slice(1));
    reject([...other, ...paused]);
    reject([...paused, ...other]);
    s.restoreEnabledBatch([...paused.toReversed(), paused[0]]);
    const joined = s.setEnabledBatch([ids[4], ids[3]], true);
    s.setEnabledBatch([ids[3]], false);
    const [replacement] = s.setEnabledBatch([ids[3]], true);
    reject([joined[0], replacement]);
    s.clearMemoryHistory(ids[3]);
    reject([joined[0]]);
  } finally {
    db.close();
  }
});

test('独立单卡重置不能拼接撤销，优先报告实际冲突，完全重复的单卡只撤一次', async () => {
  const db = repo();
  try {
    const s = await StudyService.create(db, () => base);
    const parent = folder(db).id;
    const ids = [7, 8, 9].map(n => {
      const { id } = ready(db, s, parent, 'cloze', '独立' + n);
      s.setPriority(id, n);
      return id;
    });
    const resets = ids.map(id => s.resetTodo(id));
    const reject = conflicts => {
      const before = row(db, 'SELECT total_changes() AS n').n;
      assert.throws(() => s.restoreEnabledBatch(resets), e => e.conflictCount === conflicts);
      assert.equal(row(db, 'SELECT total_changes() AS n').n, before);
    };
    reject(3);
    s.setPriority(ids[1], 3);
    reject(1);
    s.restoreEnabledBatch([resets[0], structuredClone(resets[0])]);
    s.restoreEnabledBatch([resets[2]]);
    assert.deepEqual(ids.map(id => db.getNode(id).priority), [7, 3, 9]);
  } finally {
    db.close();
  }
});
