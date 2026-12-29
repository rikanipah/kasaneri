'use strict';
const { test } = require('node:test');
const fs = require('node:fs'),
  assert = require('node:assert/strict'),
  path = require('node:path'),
  os = require('node:os');
const { Repository, StudyService } = require('../dist/storage-test.cjs');
const W = [
  0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666, 0.796, 1.4835, 0.0614, 0.2629, 1.6483,
  0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542,
];

test('整批只读计划按最近采用组归属，分组确认原样提交，断点失败时配置与排程一并回滚', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kn-plan18-')),
    db = new Repository(dir),
    now = Date.now();
  try {
    const newDeck = (title, p = null) => db.zones.createContainer('review', title, p);
    const root = db.ensureDefaultFolder(),
      a = newDeck('A'),
      b = newDeck('B', a),
      c = newDeck('C', b),
      d = newDeck('D', a),
      e = newDeck('E'),
      z = newDeck('Z', b);
    const s = await StudyService.create(db, () => now),
      cfg = s.config();
    await s.saveConfig({
      ...cfg,
      settings: { ...cfg.settings, fsrsVersion: 'FSRS-6', fsrsWeights: [], rescheduleOnChange: true },
    });
    await s.saveDeckConfig({ folderId: b, overrides: { desiredRetention: 0.92 } });
    await s.saveDeckConfig({ folderId: c, overrides: { fsrsVersion: 'FSRS-6', fsrsWeights: W } });
    const ids = [a, b, c, d, e, z].map((deck, i) => {
      const id = db.create({ kind: 'cloze', parentId: root, title: 'Q' + i, content: 'Q', answer: 'A' }).node.id;
      s.register(id);
      s.setEnabled(id, true);
      db.zones.moveCards('review', [id], deck);
      const state = {
        ...JSON.parse(db.query('select state from review_cards where node_id=?').get(id).state),
        state: 2,
        reps: 2,
        difficulty: 5,
        stability: 10,
        lastReviewAt: new Date(now - 86400000),
        dueAt: new Date(now),
      };
      db.query('UPDATE review_cards SET state=?,stage=2,due_at=? WHERE node_id=?').run(JSON.stringify(state), now, id);
      require('./seed-review-history.cjs')(db, id, state);
      return id;
    });
    const candidate = (folderId, n) => ({
      folderId,
      fsrsVersion: 'FSRS-6',
      fsrsWeights: W.map((x, i) => (i === 0 ? x + n : x)),
    });
    const batch = [candidate(null, 0.01), candidate(a, 0.02), candidate(z, 0.03)];
    const snap = () =>
      JSON.stringify([
        s.config(),
        s.deckConfig(a),
        ...['review_cards', 'settings', 'deck_settings', 'study_operations'].map(t =>
          db.query('select * from ' + t + ' order by rowid').all(),
        ),
      ]);
    const before = snap(),
      writes = () => db.query('select total_changes() n').get().n,
      w = writes();
    const plan = await s.planBatch(batch);
    assert.equal(writes(), w);
    assert.equal(snap(), before);
    const owners = new Map(plan.owners.map(x => [x.deckId, x.folderId]));
    assert.deepEqual(
      [a, b, c, d, e, z].map(d => owners.get(d)),
      [a, a, undefined, a, null, z],
    );
    assert.equal(plan.changes.length, 5);
    assert.equal(plan.summary.total.participating, 5);
    const group = x => plan.changes.filter(row => owners.get(row.deckId) === x.folderId);
    for (const x of batch) {
      const pre = snap(),
        rows = group(x),
        flags = [];
      await assert.rejects(
        s.commitBatchGroup(
          x,
          rows,
          () => flags.push(1),
          () => {
            flags.push(2);
            throw Error('checkpoint');
          },
        ),
        /checkpoint/,
      );
      assert.deepEqual(flags, [1, 2]);
      assert.equal(snap(), pre);
      await s.commitBatchGroup(
        x,
        rows,
        () => {},
        () => {},
      );
      for (const r of rows) {
        const stored = db.query('select due_at,state from review_cards where node_id=?').get(r.id);
        assert.equal(stored.due_at, r.due);
        assert.equal(stored.state, r.state);
      }
    }
    assert.deepEqual(s.deckConfig(b).effective.fsrsWeights, batch[1].fsrsWeights);
    assert.equal(s.deckConfig(b).effective.desiredRetention, 0.92);
    assert.deepEqual(s.deckConfig(c).effective.fsrsWeights, W);
    assert.deepEqual(s.deckConfig(z).effective.fsrsWeights, batch[2].fsrsWeights);
    assert.deepEqual(s.deckConfig(e).effective.fsrsWeights, batch[0].fsrsWeights);
    assert.equal(
      plan.changes.some(change => change.id === ids[2]),
      false,
    );
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('07-02 单组与批量重排：预览后移卡/暂停/改配置拦截、末张卡失效整批回滚、正常确认逐卡一致且重复确认无效', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kn-plan0702-'));
  const db = new Repository(dir);
  const now = new Date(2026, 2, 15, 10).getTime();
  try {
    const root = db.ensureDefaultFolder();
    const deckA = db.zones.createContainer('review', 'DeckA', null);
    const deckB = db.zones.createContainer('review', 'DeckB', null);
    const s = await StudyService.create(db, () => now);
    const cfg = s.config();
    await s.saveConfig({
      ...cfg,
      settings: { ...cfg.settings, fsrsVersion: 'FSRS-6', fsrsWeights: [], rescheduleOnChange: true },
    });
    const seedCard = (title, deckId, withHistory = true) => {
      const id = db.create({ kind: 'cloze', parentId: root, title, content: title, answer: 'A' }).node.id;
      s.register(id);
      s.setEnabled(id, true);
      db.zones.moveCards('review', [id], deckId);
      const state = {
        ...JSON.parse(db.query('select state from review_cards where node_id=?').get(id).state),
        state: 2,
        reps: 2,
        difficulty: 5,
        stability: 10,
        lastReviewAt: new Date(now - 86400000),
        dueAt: new Date(now),
      };
      db.query('UPDATE review_cards SET state=?,stage=2,due_at=? WHERE node_id=?').run(JSON.stringify(state), now, id);
      if (withHistory) require('./seed-review-history.cjs')(db, id, state);
      return id;
    };
    const c1 = seedCard('C1', deckA, true);
    const c2 = seedCard('C2', deckA, true);
    const c3 = seedCard('C3', deckA, true);
    const cGap = seedCard('CGap', deckA, false);
    const snap = () =>
      JSON.stringify([
        s.deckConfig(deckA),
        db.query('SELECT node_id,review_deck_id,enabled,stage,due_at,state FROM review_cards ORDER BY node_id').all(),
      ]);

    // 1) 单组预览后：移卡 / 暂停 / 改配置均令旧令牌失效且不落任何改动
    const pMove = await s.previewDeckConfig({ folderId: deckA, overrides: { desiredRetention: 0.94 } });
    assert.ok(pMove && pMove.token);
    db.zones.moveCards('review', [c3], deckB);
    const beforeMoveConfirm = snap();
    await assert.rejects(() => s.confirmDeckConfig(pMove.token), /预览已失效/);
    assert.equal(snap(), beforeMoveConfirm);
    db.zones.moveCards('review', [c3], deckA);

    const pPause = await s.previewDeckConfig({ folderId: deckA, overrides: { desiredRetention: 0.94 } });
    s.setEnabled(c3, false);
    const beforePauseConfirm = snap();
    await assert.rejects(() => s.confirmDeckConfig(pPause.token), /预览已失效/);
    assert.equal(snap(), beforePauseConfirm);
    s.setEnabled(c3, true);

    const pCfg = await s.previewDeckConfig({ folderId: deckA, overrides: { desiredRetention: 0.94 } });
    await s.saveDeckConfig({ folderId: deckA, overrides: { dailyReviewLimit: 88 } });
    const beforeCfgConfirm = snap();
    await assert.rejects(() => s.confirmDeckConfig(pCfg.token), /预览已失效/);
    assert.equal(snap(), beforeCfgConfirm);

    // 2) 批量重排：末张卡失效（在提交前暂停末张卡）时整批事务回滚，前两张卡与配置不留半批结果
    const candidate = {
      folderId: deckA,
      fsrsVersion: 'FSRS-6',
      fsrsWeights: W.map((x, i) => (i === 0 ? x + 0.05 : x)),
    };
    const plan = await s.planBatch([candidate]);
    assert.equal(plan.summary.total.participating, 3);
    assert.equal(plan.summary.total.skipped, 1);
    assert.equal(plan.summary.total.reasons['history-gap'], 1);
    const lastId = plan.changes[plan.changes.length - 1].id;
    s.setEnabled(lastId, false);
    const beforeBatchFail = snap();
    await assert.rejects(
      () => s.commitBatchGroup(candidate, plan.changes, () => {}, () => {}),
      /预览已失效/,
    );
    assert.equal(snap(), beforeBatchFail, '末张卡失效不得留下前序卡或配置的半批写入');
    s.setEnabled(lastId, true);

    // 3) 正常单组确认：逐卡核对日期、间隔、跳过卡与汇总，重复确认拒绝且无二次生效
    const pOk = await s.previewDeckConfig({
      folderId: deckA,
      overrides: { desiredRetention: 0.95, dailyReviewLimit: 88 },
    });
    assert.equal(pOk.summary.total.participating, 3);
    assert.equal(pOk.summary.total.skipped, 1);
    assert.equal(pOk.summary.total.reasons['history-gap'], 1);
    const beforeOk = new Map(
      [c1, c2, c3, cGap].map(id => [id, db.query('SELECT due_at,state FROM review_cards WHERE node_id=?').get(id)]),
    );
    await s.confirmDeckConfig(pOk.token);
    const afterOkSnap = snap();
    for (const id of [c1, c2, c3]) {
      const after = db.query('SELECT due_at,state FROM review_cards WHERE node_id=?').get(id);
      const parsed = JSON.parse(after.state);
      assert.equal(Date.parse(parsed.dueAt), after.due_at);
      assert.ok(Number.isFinite(parsed.finalIntervalDays) && parsed.finalIntervalDays >= 1);
      assert.notEqual(after.due_at, beforeOk.get(id).due_at);
    }
    assert.deepEqual(
      db.query('SELECT due_at,state FROM review_cards WHERE node_id=?').get(cGap),
      beforeOk.get(cGap),
      '被跳过的 history-gap 卡不得改写排期',
    );
    await assert.rejects(() => s.confirmDeckConfig(pOk.token), /预览已失效/);
    assert.equal(snap(), afterOkSnap, '重复确认不得二次生效');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
