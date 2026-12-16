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
