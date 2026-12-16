const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { openLibraryV48, StudyService } = require('../dist/storage-test.cjs');

test('撤销子卡评分只解除该次搁置，同日重新手动搁置的父卡保持原状', async t => {
  const root = mkdtempSync(join(tmpdir(), 'r02-bury-'));
  let now = new Date(Date.now() + 86400000).setHours(12, 0, 0, 0);
  const { repository: db } = await openLibraryV48(join(root, 'db'), join(root, 'backup'), now);
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const study = await StudyService.create(db, () => now);
  const cfg = study.config();
  await study.saveConfig({
    settings: { ...cfg.settings, prerequisiteReviewDays: 1, reviewFuzz: false, loadBalance: false },
    shortcuts: cfg.shortcuts,
  });
  const parentId = db.create({ kind: 'folder', title: '同日搁置' }).node.id;
  await study.hierarchyChanged();
  function card(title) {
    const id = db.create({ parentId, kind: 'cloze', title, content: '题', answer: '答' }).node.id;
    study.register(id);
    study.setEnabled(id, true);
    return id;
  }
  const child = card('先修子卡'), manual = card('手动再次搁置'), auto = card('仅自动搁置');
  for (const id of [manual, auto])
    study.setPrerequisite({ id, prerequisiteId: child, mode: 'require', expected: null });
  const row = id => db.query('SELECT due_at,state,buried_until,revision FROM review_cards WHERE node_id=?').get(id);
  const tagged = id => db.nodes.cardTags(id).includes('buried');
  const original = row(auto), before = row(child);
  const { item, sessionId } = study.start(null, 'cards');
  assert.equal(item.id, child);
  study.grade({ sessionId, token: item.token, revision: item.revision, rating: 4 });
  const event = db.query('SELECT event_id FROM review_log WHERE node_id=?').get(child).event_id;
  const cutoff = row(manual).buried_until;
  assert.ok(cutoff > now && tagged(manual) && tagged(auto));
  now += 1000;
  study.unbury(manual);
  assert.equal(tagged(manual), false);
  now += 1000;
  study.bury(manual, 'cards');
  const later = row(manual);
  assert.equal(later.buried_until, cutoff);
  now += 1000;
  // 联动父卡写入失败时，子卡评分和两张父卡须一起保持原状。
  const graded = row(child), automatic = row(auto);
  db.query(`CREATE TEMP TRIGGER fail_unbury BEFORE UPDATE OF buried_until ON review_cards
    WHEN OLD.buried_until > 0 AND NEW.buried_until = 0
    BEGIN SELECT RAISE(ABORT, 'test-unbury-conflict'); END`).run();
  assert.throws(() => study.undo(event), /test-unbury-conflict/);
  db.query('DROP TRIGGER fail_unbury').run();
  assert.deepEqual([row(child), row(auto), row(manual)], [graded, automatic, later]);
  assert.equal(db.query('SELECT undone_at FROM review_log WHERE event_id=?').get(event).undone_at, null);
  study.undo(event);
  assert.deepEqual(row(manual), later);
  assert.ok(tagged(manual));
  assert.equal(tagged(auto), false);
  assert.equal(row(auto).buried_until, 0);
  assert.equal(row(auto).due_at, original.due_at);
  assert.equal(row(auto).state, original.state);
  assert.equal(row(child).state, before.state);
  assert.ok(db.query('SELECT undone_at FROM review_log WHERE event_id=?').get(event).undone_at);
});
