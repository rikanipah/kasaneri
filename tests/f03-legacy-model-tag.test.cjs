const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Repository, StudyService } = require('../dist/storage-test.cjs');

for (const target of ['control', 'review_cards', 'review_log', 'both', 'unknown-log']) {
  test('旧评分缺算法标签时保护改期和原始历史 ' + target, async () => {
    const root = mkdtempSync(join(tmpdir(), 'kn-missing-tag-'));
    let db = new Repository(root);
    const now = Date.now() + 60000;
    try {
      let study = await StudyService.create(db, () => now);
      const parentId = db.create({ kind: 'folder', title: '目录' }).node.id;
      await study.hierarchyChanged();
      const id = db.create({ kind: 'cloze', parentId, title: '复习' }).node.id;
      db.save({ id, revision: 0, content: '问题', answer: '答案' });
      study.register(id);
      study.setEnabled(id, true);
      study.invalidate();
      const { sessionId, item } = study.start(null, 'cards');
      study.grade({ sessionId, token: item.token, revision: item.revision, rating: 4 });
      study.stop();
      const read = () => db.query('SELECT * FROM review_cards WHERE node_id=?').get(id);
      const log = () => db.query('SELECT * FROM review_log WHERE node_id=?').all(id);
      assert.equal(log().length, 1);
      for (const table of ['review_cards', 'review_log']) {
        if (target === table || target === 'both') {
          db.query("UPDATE " + table + " SET algorithm_version='ts-fsrs/6.0.0' WHERE node_id=?").run(id);
        }
      }
      if (target === 'unknown-log') db.query("UPDATE review_log SET algorithm_version='fixture' WHERE node_id=?").run(id);
      db.setSetting('studySettings', {
        ...study.config().settings, desiredRetention: 0.99, reviewFuzz: false, rescheduleOnChange: false,
      });
      const before = read(), originalLog = log();
      db.close();
      db = new Repository(root);
      study = await StudyService.create(db, () => now);
      assert.deepEqual(read(), before);
      const info = study.cardInfo({ id });
      const dist = study.statistics({ folderId: parentId, span: 'all' }).retrievability;
      if (target === 'control') {
        assert.equal(info.memoryGap, null);
        assert.equal(dist.total, 1);
        assert.equal(study.rescheduleCards(null), 1);
        assert.notEqual(read().due_at, before.due_at);
      } else {
        if (target !== 'review_log' && target !== 'unknown-log') {
          assert.equal(info.retrievability, null);
          assert.deepEqual(info.curve, []);
          assert.equal(dist.total, 0);
          assert.equal(dist.unavailable, 1);
        }
        assert.ok(info.memoryGap);
        assert.equal(study.rescheduleCards(null), 0);
        assert.deepEqual(read(), before);
      }
      assert.deepEqual(log(), originalLog);
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}
