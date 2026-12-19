/** Anki 26.11 的复习图将日切首秒记在前一天，学习日统计仍按本地日切。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { openLibraryV48, StudyService } = require('../dist/storage-test.cjs');

async function fixture(t, hour) {
  const root = mkdtempSync(join(tmpdir(), 'review-boundary-'));
  const start = new Date(2026, 10, 1, hour).getTime();
  const now = start + 7200000;
  const db = (await openLibraryV48(join(root, 'library'), join(root, 'backup'), now)).repository;
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const service = await StudyService.create(db, () => now);
  const config = service.config();
  await service.saveConfig({ ...config, settings: { ...config.settings, dayStartHour: hour } });
  const parentId = db.create({ kind: 'folder', title: '日切' }).node.id;
  await service.hierarchyChanged();
  const id = db.create({ kind: 'cloze', title: '测', parentId, content: 'Q', answer: 'A' }).node.id;
  service.register(id);
  service.setEnabled(id, true);
  const insert = db.query(
    "INSERT INTO review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details,undone_at) VALUES(?,?,?,3,'ts-fsrs/6.0.0:FSRS-6',?,'{}',?,?)",
  );
  let seq = 0;
  return {
    add(offset, durationMs, undone = false) {
      insert.run('r' + ++seq, id, start + offset, JSON.stringify({ state: 2, scheduledDays: 21 }),
        JSON.stringify({ durationMs }), undone ? now : null);
    },
    read: scoped => service.statistics({ span: 'all', folderId: scoped ? 'review-deck:default' : undefined }),
  };
}

for (const hour of [0, 4, 7]) {
  test('复习图在 ' + hour + ' 点日切首秒单独归日，日历和留存不移动', async t => {
    const { add, read } = await fixture(t, hour);
    for (const [offset, ms] of [[-1, 100], [0, 200], [1, 300], [999, 400], [1000, 500], [1001, 0], [900000, 700]])
      add(offset, ms);
    add(999, 800, true);
    for (const scoped of [false, true]) {
      const stats = read(scoped);
      assert.deepEqual(stats.calendar, { '2026-10-31': 1, '2026-11-01': 6 });
      assert.equal(stats.todayDetail.answerCount, 6);
      assert.equal(stats.todayDetail.answerMillis, 2100);
      assert.equal(stats.trueRetention.today.maturePassed, 6);
      assert.equal(stats.trueRetention.yesterday.maturePassed, 1);
      assert.equal(stats.reviews.count[-1].mature, 4);
      assert.equal(stats.reviews.time[-1].mature, 1000);
      assert.equal(stats.reviews.count[0].mature, 3);
      assert.equal(stats.reviews.time[0].mature, 1200);
    }
  });
}

test('首秒缺耗时只标记复习图前一天，当日零耗时仍有凭据', async t => {
  const { add, read } = await fixture(t, 4);
  add(999, undefined);
  add(1000, 0);
  const stats = read(true);
  assert.equal(stats.todayDetail.missingTime, true);
  assert.deepEqual(stats.calendar, { '2026-11-01': 2 });
  assert.equal(stats.reviews.count[-1].mature, 1);
  assert.equal(stats.reviews.time[-1].missingTime, true);
  assert.equal(stats.reviews.count[0].mature, 1);
  assert.equal(stats.reviews.time[0].mature, 0);
  assert.equal(stats.reviews.time[0].missingTime, undefined);
});
