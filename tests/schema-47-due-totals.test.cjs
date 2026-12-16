const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Repository, StudyService } = require('../dist/storage-test.cjs');

const scratch = mkdtempSync(join(tmpdir(), 'kn-schema-47-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));

const DAY = 86400000;

function assertTotalsMatchSql(repo) {
  const revDirect = repo
    .query(`SELECT review_deck_id,COALESCE(folder_id,'') AS fid,stage,COALESCE(day_learning,0) AS dl,
      CASE WHEN due_at>=0 THEN CAST(due_at/86400000 AS INTEGER) ELSE -1 END AS d,COUNT(*) AS n
      FROM review_cards
      WHERE enabled=1 AND eligible=1 AND COALESCE(buried_until,0)=0 AND due_at IS NOT NULL
      GROUP BY 1,2,3,4,5 ORDER BY 1,2,3,4,5`)
    .all();
  const revMat = repo
    .query(`SELECT review_deck_id,folder_id AS fid,stage,day_learning AS dl,due_day AS d,total AS n
      FROM review_due_day_totals WHERE due_day>=-1 AND total>0 ORDER BY 1,2,3,4,5`)
    .all();
  assert.deepEqual(revMat, revDirect);

  const readDirect = repo
    .query(`SELECT COALESCE(folder_id,'') AS fid,
      CASE WHEN due_at>=0 THEN CAST(due_at/86400000 AS INTEGER) ELSE -1 END AS d,COUNT(*) AS n
      FROM reading_state
      WHERE enabled=1 AND eligible=1 AND COALESCE(buried_until,0)=0 AND due_at IS NOT NULL
      GROUP BY 1,2 ORDER BY 1,2`)
    .all();
  const readMat = repo
    .query(`SELECT folder_id AS fid,due_day AS d,total AS n
      FROM reading_due_day_totals WHERE due_day>=-1 AND total>0 ORDER BY 1,2`)
    .all();
  assert.deepEqual(readMat, readDirect);
}

test('schema 47 按到期日物化表与触发器在增删改、搁置、暂停、移动与撤销下严格一致', async () => {
  const now = new Date('2026-12-13T14:00:00Z').getTime();
  const dir = join(scratch, 'mat-invariants');
  const repo = new Repository(dir, join(dir, 'trash'));
  try {
    assert.equal(repo.info().schemaVersion, 47);
    const study = await StudyService.create(repo, () => now);
    const f1 = repo.create({ kind: 'folder', title: 'F1', parentId: null }).node;
    const f2 = repo.create({ kind: 'folder', title: 'F2', parentId: null }).node;
    const d1 = repo.zones.createContainer('review', 'D1', null);

    const c1 = repo.create({ kind: 'cloze', title: 'C1', content: 'q1', answer: 'a1', parentId: f1.id }).node;
    const c2 = repo.create({ kind: 'cloze', title: 'C2', content: 'q2', answer: 'a2', parentId: f1.id }).node;
    const m1 = repo.create({ kind: 'material', title: 'M1', parentId: f1.id }).node;
    repo.save({ id: m1.id, title: 'M1', content: 'body1', answer: '', revision: m1.revision });
    study.register(c1.id, d1.id);
    study.register(c2.id, d1.id);
    study.setEnabled(c1.id, true);
    study.setEnabled(c2.id, true);
    study.register(m1.id);
    study.setPushEnabled(m1.id, true);

    // 设置跨日、当日早于 now、当日晚于 now 等不同到期时刻
    repo.query('UPDATE review_cards SET due_at=?,stage=2 WHERE node_id=?').run(now - 3 * DAY, c1.id);
    repo.query('UPDATE review_cards SET due_at=?,stage=2 WHERE node_id=?').run(now - 60000, c2.id);
    repo.query('UPDATE reading_state SET due_at=? WHERE node_id=?').run(now - 2 * DAY, m1.id);
    await study.reloadSettings();
    study.invalidate();
    assertTotalsMatchSql(repo);

    // 评分、搁置、解除搁置、暂停、恢复、移动文件夹均保持一致
    let snap = study.start(null, 'cards');
    assert.equal(snap.counts.review, 2);
    snap = study.grade({ sessionId: snap.sessionId, token: snap.item.token, revision: snap.item.revision, rating: 3 });
    assert.equal(snap.counts.review, 1);
    assertTotalsMatchSql(repo);

    study.undo();
    assertTotalsMatchSql(repo);

    study.bury(c1.id);
    assert.equal(study.start(null, 'cards').counts.review, 1);
    assertTotalsMatchSql(repo);

    study.unbury(c1.id);
    assert.equal(study.start(null, 'cards').counts.review, 2);
    assertTotalsMatchSql(repo);

    // 先修阻塞减扣验证
    study.setPrerequisite({ id: c2.id, prerequisiteId: c1.id, mode: 'require', expected: null });
    assert.equal(study.start(null, 'cards').counts.review, 1);

    // 待办读完、撤销、移动目录
    let rSnap = study.start(null, 'reading');
    assert.equal(rSnap.counts.readingDue, 1);
    rSnap = study.grade({
      sessionId: rSnap.sessionId,
      token: rSnap.item.token,
      revision: rSnap.item.revision,
      action: 'read',
    });
    assert.equal(rSnap.counts.readingDue, 0);
    assertTotalsMatchSql(repo);

    study.undo();
    assertTotalsMatchSql(repo);

    repo.move(m1.id, f2.id);
    await study.reloadSettings();
    study.invalidate();
    assertTotalsMatchSql(repo);
    assert.equal(study.folderCounts()[f2.id].readingDue, 1);
    assert.equal(study.folderCounts()[f1.id].readingDue, 0);

    repo.remove(c2.id);
    assertTotalsMatchSql(repo);
  } finally {
    repo.close();
  }
});
