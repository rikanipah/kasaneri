const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Repository, StudyService } = require('../dist/storage-test.cjs');

function material(db, study, parentId, content) {
  const { node } = db.create({ kind: 'material', parentId, title: '待办卡' });
  if (content) db.save({ id: node.id, revision: node.revision, content, answer: '' });
  study.register(node.id);
  study.invalidate();
  return node.id;
}

test('手动稍后只改变当前卡，撤销还原额度和日志，不计作自动延后', async () => {
  const db = new Repository(mkdtempSync(join(tmpdir(), 'reading-later-')));
  try {
    const now = Date.now() + 60000;
    const folder = db.create({ kind: 'folder', title: '待办' }).node;
    const study = await StudyService.create(db, () => now);
    await study.saveDeckConfig({ folderId: folder.id, overrides: { readingPerDay: 2 } });
    const cards = Array.from({ length: 3 }, () => material(db, study, folder.id, '材料'));
    const rows = () => db.query('SELECT node_id, due_at, last_read_at, interval_ms, reps, postponed_at FROM reading_state ORDER BY node_id').all();
    const before = rows();
    const active = () => db.query("SELECT node_id FROM reading_log WHERE action='later' AND undone_at IS NULL").all();
    const current = study.startDeck(folder.id, 'reading');
    assert.ok(cards.includes(current.item.id));
    assert.deepEqual([current.completed, current.postponed, current.counts.readingDue], [0, 0, 2]);
    const next = study.grade({
      sessionId: current.sessionId, token: current.item.token, revision: current.item.revision, action: 'later',
    });
    assert.deepEqual([next.completed, next.postponed, next.counts.readingDue], [1, 0, 1]);
    assert.equal(study.folderCountSummary(folder.id).readingDue, next.counts.readingDue);
    assert.deepEqual(active().map(row => row.node_id), [current.item.id]);
    const later = rows();
    const changed = later.find(row => row.node_id === current.item.id);
    assert.equal(changed.due_at, current.item.pushPreview.later);
    assert.equal(changed.postponed_at, 0);
    const others = rows => rows.filter(row => row.node_id !== current.item.id);
    assert.deepEqual(others(later), others(before));
    const restored = study.undo(current.item.token, current.sessionId);
    assert.deepEqual([restored.completed, restored.postponed, restored.counts.readingDue], [0, 0, 2]);
    assert.equal(study.folderCountSummary(folder.id).readingDue, restored.counts.readingDue);
    assert.equal(restored.sessionId, current.sessionId);
    assert.equal(restored.item.id, current.item.id);
    assert.notEqual(restored.item.token, current.item.token);
    assert.deepEqual(rows(), before);
    assert.equal(active().length, 0);
    assert.equal(db.query('SELECT count(*) n FROM reading_log WHERE undone_at IS NOT NULL').get().n, 1);
  } finally {
    db.close();
  }
});

test('旁路空卡写入及撤回正文：全局和目录计数同源，不改当前卡、令牌或历史', async () => {
  const db = new Repository(mkdtempSync(join(tmpdir(), 'reading-counts-')));
  try {
    const now = Date.now() + 60000;
    const root = db.create({ kind: 'folder', title: '父' }).node.id;
    const child = db.create({ kind: 'folder', title: '子', parentId: root }).node.id;
    const sibling = db.create({ kind: 'folder', title: '同级', parentId: root }).node.id;
    const other = db.create({ kind: 'folder', title: '其他' }).node.id;
    const study = await StudyService.create(db, () => now);
    const original = material(db, study, child, 'B');
    material(db, study, sibling, 'S');
    material(db, study, other, 'T');
    const active = study.startDeck(child, 'reading');
    assert.equal(active.item.id, original);
    const side = material(db, study, original, '');
    const edit = content => {
      const node = db.getNode(side);
      db.save({ id: side, revision: node.revision, content, answer: '' });
      study.invalidate();
    };
    const verify = expected => {
      const tree = study.folderCounts();
      const scopes = [null, root, child, sibling, other];
      for (const [i, scope] of scopes.entries()) {
        const result = study.folderCountSummary(scope);
        assert.deepEqual(result.folders, tree);
        assert.equal(result.readingDue, expected[i]);
        if (scope) assert.equal(tree[scope].readingDue, expected[i]);
      }
      const shown = study.snapshot('reading');
      assert.equal(shown.sessionId, active.sessionId);
      assert.equal(shown.item.id, original);
      assert.equal(shown.item.token, active.item.token);
      assert.equal(shown.completed, 0);
      assert.equal(shown.counts.readingDue, expected[2]);
      assert.equal(db.query('SELECT count(*) n FROM reading_log').get().n, 0);
    };
    verify([4, 3, 2, 1, 1]);
    edit('C');
    verify([4, 3, 2, 1, 1]);
    study.setHold(side, true);
    verify([3, 2, 1, 1, 1]);
    study.setHold(side, false);
    verify([4, 3, 2, 1, 1]);
    edit('');
    verify([4, 3, 2, 1, 1]);
    edit('C');
    const config = study.config();
    await study.saveConfig({ settings: { ...config.settings, readingPerDay: 2 }, shortcuts: config.shortcuts });
    await study.saveDeckConfig({ folderId: root, overrides: { readingPerDay: 3 } });
    for (const [scope, expected] of [[null, 2], [root, 3], [child, 2], [sibling, 1], [other, 1]]) {
      const snapshot = scope === null ? study.start(null, 'reading') : study.startDeck(scope, 'reading');
      assert.equal(snapshot.folderId, scope);
      const summary = study.folderCountSummary(scope);
      assert.equal(snapshot.counts.readingDue, expected);
      assert.equal(summary.readingDue, snapshot.counts.readingDue);
    }
    const scoped = study.startDeck(child, 'reading');
    study.start(null, 'cards');
    assert.equal(study.folderCountSummary(child).readingDue, scoped.counts.readingDue);
    assert.equal(study.snapshot('reading').item.token, scoped.item.token);
    study.stop('cards');
    await study.saveDeckConfig({ folderId: root, overrides: { readingPerDay: 1 } });
    for (const scope of [root, child, sibling]) {
      const snapshot = study.startDeck(scope, 'reading');
      assert.equal(snapshot.folderId, scope);
      assert.equal(snapshot.counts.readingDue, 1);
      assert.equal(study.folderCountSummary(scope).readingDue, snapshot.counts.readingDue);
    }
  } finally {
    db.close();
  }
});
