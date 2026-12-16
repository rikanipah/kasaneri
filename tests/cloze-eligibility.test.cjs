/** 检测卡正文完整度不改变已登记的复习资格、标题或启停状态。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { Repository, StudyService } = require('../dist/storage-test.cjs');

for (const [label, content, answer] of [
  ['空白', '', ''],
  ['仅题目', 'Q', ''],
  ['仅答案', '', 'A'],
  ['清空', ' ', '\n'],
]) {
  test('检测卡保存与重开后仍可复习和评价，停用后不重新启用：' + label, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'cloze-eligibility-'));
    let db = new Repository(dir);
    t.after(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    });
    const now = Date.now() + 60000;
    let service = await StudyService.create(db, () => now);
    const parentId = db.create({ kind: 'folder', title: '目录' }).node.id;
    await service.hierarchyChanged();
    const title = '手动命名';
    const { id } = db.create({ kind: 'cloze', parentId, title }).node;
    db.save({ id, revision: 0, content: '问题', answer: '答案' });
    service.register(id);
    service.setEnabled(id, true);
    const save = () => {
      db.save({ id, revision: db.getNode(id).revision, content, answer });
      service.invalidate();
    };
    function check(enabled) {
      assert.equal(db.getNode(id).title, title);
      const row = db.query('SELECT enabled,eligible FROM review_cards WHERE node_id=?').get(id);
      assert.equal(row.enabled, enabled);
      assert.equal(row.eligible, 1);
      assert.equal(service.counts()[parentId].new, enabled);
      assert.equal(db.query('SELECT coalesce(sum(total),0) n FROM review_due_day_totals').get().n, enabled);
    }
    check(1);
    save();
    check(1);
    db.close();
    db = new Repository(dir);
    service = await StudyService.create(db, () => now);
    check(1);
    service.setEnabled(id, false);
    save();
    check(0);
    assert.equal(service.startDeck(parentId, 'cards').item?.id, undefined);
    service.setEnabled(id, true);
    const { sessionId, item } = service.startDeck(parentId, 'cards');
    assert.equal(item?.id, id);
    service.grade({ sessionId, token: item.token, revision: item.revision, rating: 3 });
    assert.equal(db.query('SELECT COUNT(*) n FROM review_log WHERE node_id=?').get(id).n, 1);
  });
}
