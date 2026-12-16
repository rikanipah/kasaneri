/** F05 集中到期重排。固定算法日、学习日与配置，使用实际调度器与完整的评分历史。 */
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {mkdtempSync, rmSync} = require('node:fs');
const {join} = require('node:path');
const {tmpdir} = require('node:os');
const {
  Repository, StudyService, stableRandom, constrainedFuzzBounds, offsetStudyDayStart, studyDayInterval,
} = require('../dist/storage-test.cjs');
const seedHistory = require('./seed-review-history.cjs');

const now = new Date(2032, 6, 10, 12).getTime();
const offset = days => offsetStudyDayStart(now, 4, days);
const target = offset(1);

async function fixture(t, groups) {
  const dir = mkdtempSync(join(tmpdir(), 'kn-f19-'));
  const db = new Repository(dir);
  t.after(() => {
    db.close();
    rmSync(dir, {recursive: true, force: true, maxRetries: 3});
  });
  const folder = db.ensureDefaultFolder();
  const study = await StudyService.create(db, () => now);
  async function balance(enabled) {
    const config = study.config();
    await study.saveConfig({
      shortcuts: config.shortcuts,
      settings: {
        ...config.settings, fsrsVersion: 'FSRS-6', fsrsWeights: [], desiredRetention: .9,
        maximumInterval: 365, reviewFuzz: false, loadBalance: enabled, dayStartHour: 4,
        easyDays: [1, 1, 1, 1, 1, 1, 1], rescheduleOnChange: false,
      },
    });
  }
  await balance(false);
  const original = new Map();
  db.transaction(() => {
    for (const [days, count] of groups) {
      for (let i = 0; i < count; i++) {
        const id = db.create({parentId: folder, kind: 'cloze', title: days + '-' + i, content:'Q', answer:'A'}).node.id;
        study.register(id);
        study.setEnabled(id, true);
        const raw = db.query('SELECT state FROM review_cards WHERE node_id=?').get(id);
        const state = {
          ...JSON.parse(raw.state), state: 2, stability: days, difficulty: 5, reps: 2,
          lapses: 0, scheduledDays: days, finalIntervalDays: days,
          lastReviewAt: new Date(offset(1 - days)).toISOString(), dueAt: new Date(target).toISOString(),
        };
        original.set(id, state);
        db.query('UPDATE review_cards SET state=?,stage=2,day_learning=0,due_at=? WHERE node_id=?')
          .run(JSON.stringify(state), target, id);
        seedHistory(db, id, state);
      }
    }
  });
  study.invalidate();
  const rows = () => db.query('SELECT node_id AS id,state,due_at AS due,eligible FROM review_cards ORDER BY node_id')
    .all().map(row => ({...row, state: JSON.parse(row.state)}));
  const history = () => db.query('SELECT * FROM review_log ORDER BY event_id').all();
  const logs = history();
  assert.equal(logs.length, original.size * 2);
  assert.equal(study.rescheduleCards(null), original.size);
  const off = rows();
  for (const {id, state, due, eligible} of off) {
    assert.equal(eligible, 1);
    assert.equal(due, target);
    assert.equal(state.algorithmRoundedDays, original.get(id).stability);
    assert.equal(Date.parse(state.algorithmDueAt), target);
  }
  assert.equal(study.rescheduleCards(null), 0);
  await balance(true);
  study.rescheduleCards(null);
  const on = rows();
  assert.equal(on.length, original.size);
  for (const [index, {id, state, due}] of on.entries()) {
    const {dueAt, finalIntervalDays, ...rest} = state;
    const {dueAt: oldDue, finalIntervalDays: oldDays, ...baseline} = off[index].state;
    assert.deepEqual(rest, baseline, '均衡不得改变记忆或算法基准');
    for (const [key, value] of Object.entries(original.get(id))) {
      if (key !== 'dueAt' && key !== 'finalIntervalDays') assert.deepEqual(state[key], value, key);
    }
    const [lo, hi] = constrainedFuzzBounds(state.algorithmIntervalDays, 1, 365);
    assert.equal(Date.parse(dueAt), due);
    assert.equal(finalIntervalDays, studyDayInterval(Date.parse(state.lastReviewAt), due, 4));
    assert.ok(finalIntervalDays >= lo && finalIntervalDays <= hi);
    assert.equal(due, offsetStudyDayStart(Date.parse(state.lastReviewAt), 4, finalIntervalDays));
    if (lo === hi) assert.equal(due, target, '无空间时不得强制移走');
  }
  const restart = await StudyService.create(db, () => now);
  assert.equal(restart.rescheduleCards(null), 0);
  assert.deepEqual(rows(), on);
  assert.deepEqual(history(), logs);
  return {db, on, rows, study: restart};
}

function distribution(rows) {
  const long = rows.find(x => x.state.stability === 200).state;
  const [lo, hi] = constrainedFuzzBounds(long.algorithmIntervalDays, 1, 365);
  const counts = Array(hi - lo + 1).fill(0);
  for (const row of rows) {
    const index = studyDayInterval(Date.parse(long.lastReviewAt), row.due, 4) - lo;
    assert.ok(index >= 0 && index < counts.length);
    counts[index]++;
  }
  assert.equal(counts.reduce((a,b) => a + b, 0), rows.length);
  return counts;
}

test('F05 集中同窗长卡跨 128 张批次，拥挤日向低负载日分散，含空桶核差值', async t => {
  const {on} = await fixture(t, [[200, 540]]);
  const counts = distribution(on);
  t.diagnostic(JSON.stringify({before: on.length, after: counts}));
  assert.ok(counts.length > 1);
  assert.ok(Math.max(...counts) - Math.min(...counts) <= 2, '等权同窗的最大最小负载差应不超过 2 张');
});

test('F05 长短混排保护短卡与单点窗口，不改变单独安排的短卡日期', async t => {
  const {db, on, rows, study} = await fixture(t, [[200, 510], [3, 24], [1, 6]]);
  const counts = distribution(on);
  t.diagnostic(JSON.stringify({before: on.length, after: counts}));
  const short = list => list.filter(row => row.state.stability < 200);
  assert.equal(short(on).length, 30);
  assert.equal(on.filter(row => row.state.stability === 1 && row.due === target).length, 6);
  assert.ok(Math.max(...counts) < on.length);
  db.query("UPDATE review_cards SET enabled=0 WHERE json_extract(state,'$.stability')=200").run();
  study.invalidate();
  study.rescheduleCards(null);
  assert.deepEqual(short(rows()), short(on), '长卡有更大调整空间，不能占用短卡原有安排');
});
test('F05 只开抖动时按固定种子选日，关闭后还原算法日', async t => {
  const {study, rows, on} = await fixture(t, [[200, 32]]);
  for (const reviewFuzz of [true, false]) {
    const cfg = study.config();
    await study.saveConfig({...cfg, settings: {...cfg.settings, loadBalance: false, reviewFuzz}});
    study.rescheduleCards(null);
    const result = rows();
    for (const [i, {id, state, due}] of result.entries()) {
      const [lo, hi] = constrainedFuzzBounds(state.algorithmIntervalDays, 1, 365);
      const picked = lo + Math.floor(stableRandom(id + '|' + state.reps) * (hi - lo + 1));
      assert.equal(state.algorithmDueAt, on[i].state.algorithmDueAt);
      assert.equal(due, reviewFuzz ? offsetStudyDayStart(Date.parse(state.lastReviewAt), 4, picked)
        : Date.parse(state.algorithmDueAt));
    }
    assert.equal(study.rescheduleCards(null), 0);
    assert.deepEqual(rows(), result);
  }
});
