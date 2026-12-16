'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createHash } = require('node:crypto');
const { Repository, StudyService } = require('../dist/storage-test.cjs');
const cutoff = new Date(2026, 0, 2, 4).getTime();
const now = cutoff + 3 * 86400000;

async function fixture(t, ignoreRevlogsBefore = '') {
  const dir = mkdtempSync(join(tmpdir(), 'card-curve-'));
  const db = new Repository(dir);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const s = await StudyService.create(db, () => now);
  const cfg = s.config();
  await s.saveConfig({
    ...cfg,
    settings: { ...cfg.settings, fsrsVersion: 'FSRS-6', fsrsWeights: [], dayStartHour: 4, ignoreRevlogsBefore },
  });
  const parentId = db.ensureDefaultFolder();
  await s.hierarchyChanged();
  const id = db.create({ kind: 'cloze', parentId, title: '复习', content: '问题', answer: '答案' }).node.id;
  s.register(id);
  s.setEnabled(id, true);
  const fresh = JSON.parse(db.query('SELECT state FROM review_cards WHERE node_id=?').get(id).state);
  const mature = (reps, at) => ({
    ...fresh, state: 2, reps, stability: 8, difficulty: 5, lastReviewAt: new Date(at), dueAt: new Date(now),
  });
  const stmt = db.query(`INSERT INTO review_log
    (event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details,undone_at)
    VALUES(?,?,?,3,'ts-fsrs/6.0.0:FSRS-6',?,?,?,?)`);
  const insert = (key, at, before, after, details = {}, undone = null) =>
    stmt.run(key, id, at, JSON.stringify(before), JSON.stringify(after), JSON.stringify(details), undone);
  const update = state => {
    db.query('UPDATE review_cards SET state=?,stage=2,due_at=? WHERE node_id=?').run(JSON.stringify(state), now, id);
    s.invalidate();
  };
  const fingerprint = () => {
    const hash = createHash('sha256');
    for (const table of ['review_cards', 'review_log']) {
      for (const row of db.query('SELECT * FROM ' + table + ' ORDER BY rowid').iterate()) hash.update(JSON.stringify(row));
    }
    return hash.digest('hex');
  };
  return { db, s, id, fresh, mature, insert, update, fingerprint };
}

for (const size of [2048, 2049, 4099]) {
  test('同毫秒逆序翻页与完整有效评价一致，显示查询使用索引 ' + size, async t => {
    const { db, s, id, fresh, mature, insert, update, fingerprint } = await fixture(t);
    const expected = [];
    db.transaction(() => {
      let prev = fresh;
      for (let i = 1; i <= size; i++) {
        const at = cutoff + (i === 1 ? 0 : 86400000);
        const key = (i % 2 ? 'z' : 'a') + i;
        const next = mature(i, at);
        if (i % 37 === 0) insert('undo' + i, at, prev, next, {}, now);
        insert(key, at, prev, next);
        expected.push(key);
        prev = next;
      }
      update(prev);
    });
    expected.reverse();
    const before = fingerprint(), query = db.query.bind(db), plans = [];
    db.query = sql => {
      const stmt = query(sql);
      if (!/SELECT event_id AS id,\s*reviewed_at AS at,\s*rating FROM review_log/i.test(sql)) return stmt;
      return { all(...args) {
        assert.equal(args.at(-1), 2049);
        const plan = query('EXPLAIN QUERY PLAN ' + sql).all(...args).map(r => r.detail).join(' ');
        assert.match(plan, /SEARCH review_log USING INDEX review_log_card_time/);
        assert.doesNotMatch(plan, /TEMP B-TREE/);
        plans.push(plan);
        return stmt.all(...args);
      } };
    };
    const first = s.cardInfo({ id });
    assert.equal(first.memoryGap, null);
    assert.equal(first.reviewCount, size);
    let page = first, offset = 0;
    for (;;) {
      const rows = page.curveHistory;
      assert.deepEqual(rows.map(r => r.id), expected.slice(offset, offset + 2048));
      assert.ok(rows.every(r => r.source === 'replay' && r.probabilities.length > 0));
      offset += rows.length;
      if (offset === size) {
        assert.equal(page.curveCursor, null);
        break;
      }
      assert.deepEqual(page.curveCursor, { at: rows.at(-1).at, id: rows.at(-1).id });
      page = s.cardInfo({ id, curveCursor: page.curveCursor });
    }
    assert.deepEqual(s.cardInfo({ id, offset: 1 }).curveHistory, []);
    assert.equal(plans.length, Math.ceil(size / 2048));
    assert.deepEqual(s.cardInfo({ id, horizon: 7 }).curveHistory, first.curveHistory);
    assert.equal(fingerprint(), before);
  });
}

test('本地四点前一毫秒与非训练来源仍可查看，独立排除回放', async t => {
  const { s, id, fresh, mature, insert, update, fingerprint } = await fixture(t, '2026-01-02');
  insert('early', cutoff - 1, fresh, mature(1, cutoff - 1));
  insert('manual', cutoff, fresh, mature(1, cutoff), { anki: { type: 4, ivl: 1 } });
  insert('start', cutoff, fresh, mature(1, cutoff));
  update(mature(1, cutoff));
  const before = fingerprint();
  const rows = s.cardInfo({ id }).curveHistory;
  assert.deepEqual(rows.map(r => [r.id, r.source]), [['start', 'replay'], ['manual', 'excluded'], ['early', 'excluded']]);
  assert.ok(rows.slice(1).every(r => r.probabilities.length === 0));
  assert.equal(fingerprint(), before);
});

test('前驱缺失且快照不可核实时不能从新卡伪造曲线', async t => {
  const { s, id, mature, insert, update, fingerprint } = await fixture(t);
  insert('broken', cutoff + 1, mature(5, cutoff), {});
  update(mature(6, cutoff + 1));
  const before = fingerprint();
  const info = s.cardInfo({ id });
  assert.equal(info.memoryGap, 'history-gap');
  assert.equal(info.curveHistory[0].source, 'gap');
  assert.deepEqual(info.curveHistory[0].probabilities, []);
  assert.equal(fingerprint(), before);
});

test('前驱缺失时只展示可核实本卡同版本的历史快照', async t => {
  const { s, id, mature, insert, update } = await fixture(t);
  const state = { ...mature(6, cutoff + 1), cardId: id };
  insert('saved', cutoff + 1, mature(5, cutoff), state);
  insert('foreign', cutoff + 2, state, { ...mature(7, cutoff + 2), cardId: 'other' });
  update(mature(7, cutoff + 2));
  const rows = s.cardInfo({ id }).curveHistory;
  assert.deepEqual(rows.map(r => r.source), ['gap', 'snapshot']);
  assert.equal(rows[1].stability, 8);
  assert.equal(rows[1].until, cutoff + 2);
});
