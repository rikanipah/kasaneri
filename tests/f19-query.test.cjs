'use strict';
const { test } = require('node:test');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const { Repository, StudyService, LoadBalancer, offsetStudyDayStart, constrainedFuzzBounds } =
  require('../dist/storage-test.cjs');

test('跨页双向关联与逐卡 SQL 一致，待排排除、已排覆盖，远期只读候选窗口', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kn-query19-'));
  const repo = new Repository(dir);
  t.after(() => { repo.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const now = new Date(2030, 0, 12, 12).getTime(), last = now - 86400000;
  const at = offset => offsetStudyDayStart(last, 4, offset);
  const service = await StudyService.create(repo, () => now);
  const cfg = service.config();
  await service.saveConfig({
    ...cfg,
    settings: {
      ...cfg.settings, fsrsVersion: 'FSRS-6', fsrsWeights: [], desiredRetention: 0.9,
      dayStartHour: 4, maximumInterval: 180, loadBalance: true, rescheduleOnChange: true,
    },
  });
  const parentId = repo.ensureDefaultFolder();
  const ids = [], query = repo.query.bind(repo);
  const connect = query("INSERT INTO card_relations(parent_id,child_id,kind) VALUES(?,?,'memory')");
  repo.transaction(() => {
    for (let i = 0; i < 135; i++) {
      const id = repo.create({ kind: 'cloze', parentId, title: 'Q' + i, content: 'Q', answer: 'A' }).node.id;
      service.register(id);
      service.setEnabled(id, true);
      const due = i < 131 ? now : at(i === 131 ? 90 : 20);
      const state = {
        ...JSON.parse(query('SELECT state FROM review_cards WHERE node_id=?').get(id).state),
        state: 2, reps: 2, difficulty: 5, stability: [1, 140, 180][i] ?? 20,
        lastReviewAt: new Date(last), dueAt: new Date(due),
      };
      query('UPDATE review_cards SET state=?,stage=2,due_at=? WHERE node_id=?').run(JSON.stringify(state), due, id);
      if (i < 131) require('./seed-review-history.cjs')(repo, id, state);
      if (i === 133) query('UPDATE review_cards SET enabled=0 WHERE node_id=?').run(id);
      if (i === 134) query('UPDATE review_cards SET eligible=0 WHERE node_id=?').run(id);
      if (i) connect.run(ids[i-1], id);
      ids.push(id);
    }
    connect.run(ids[4], ids[3]);
    for (const id of ids.slice(132)) connect.run(id, ids[3]);
  });
  const windows = [], pages = [], loads = [];
  let oracle = false, pending = 0, moved = 0;
  repo.query = sql => {
    const stmt = query(sql);
    if (oracle) return stmt;
    assert.doesNotMatch(sql, /FROM card_relations/i, '批次不可退回逐卡 SQL');
    if (/JOIN card_relations/i.test(sql)) return {
      iterate(json) { pages.push(JSON.parse(json)); return stmt.iterate(json); },
    };
    if (/GROUP BY r\.review_deck_id,\s*r\.due_at/i.test(sql)) return {
      iterate(json) {
        windows.push(JSON.parse(json));
        loads.push(...stmt.iterate(json));
        return loads;
      },
    };
    return stmt;
  };
  const single = LoadBalancer.prototype.relatedDueOffsets;
  t.mock.method(LoadBalancer.prototype, 'relatedDueOffsets', function (...args) {
    const [id, , , , waiting, planned, related] = args;
    const actual = single.apply(this, args);
    assert.ok(Array.isArray(related));
    if (id === ids[3]) {
      assert.equal(related.filter(r => r.id === ids[4]).length, 1);
      assert.ok(related.some(r => r.id === ids[132]));
      assert.ok(!related.some(r => ids.slice(133).includes(r.id)));
    }
    if (related.some(r => waiting.has(r.id))) pending++;
    if (related.some(r => planned.has(r.id) && planned.get(r.id) !== r.dueAt) && actual.length) moved++;
    oracle = true;
    try {
      const expected = single.apply(this, args.slice(0, 6));
      assert.deepEqual([...actual].sort(), expected.sort(), id);
    } finally { oracle = false; }
    return actual;
  });
  const check = () => {
    assert.equal(windows.length, 1);
    assert.deepEqual(windows[0], [20, 140, 180].map(n => {
      const [lo, hi] = constrainedFuzzBounds(n, 1, 180);
      return { from: at(lo), to: at(hi + 1) };
    }));
    assert.deepEqual(loads.map(r => [r.dueAt, r.count]), [[at(20), 1]]);
    assert.deepEqual(pages.map(p => p.length), [128, 2]);
    assert.deepEqual(pages.flat(), [...ids.slice(3, 131).sort(), ids[2], ids[1]]);
    assert.ok(pending > 0 && moved > 0);
    pages.length = windows.length = loads.length = pending = moved = 0;
  };
  const changes = () => query('SELECT total_changes() n').get().n;
  const before = changes();
  const W = [
    0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666, 0.796, 1.4835, 0.0614, 0.2629, 1.6483,
    0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542,
  ];
  const plan = await service.planBatch([{ folderId: null, fsrsVersion: 'FSRS-6', fsrsWeights: W }]);
  assert.equal(changes(), before);
  assert.equal(plan.changes.length, 131);
  check();
  const current = service.config();
  await service.saveConfig({ ...current, settings: { ...current.settings, fsrsWeights: W } });
  check();
  for (const { id, due, state } of plan.changes) {
    const row = query('SELECT due_at,state FROM review_cards WHERE node_id=?').get(id);
    assert.equal(row.due_at, due);
    assert.equal(row.state, state);
  }
});
