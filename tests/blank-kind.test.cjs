/** 空白卡改型保留待办身份，资格与执行状态分别校验。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { Repository, StudyService, ContentJournal } = require('../dist/storage-test.cjs');
const now = Date.now() + 60000;
const createService = db => StudyService.create(db, () => now);
function verify(db, id, kind, enabled) {
  const row = db
    .query(
      'SELECT kind,title,study_ready,push_ready,enabled,eligible FROM nodes n JOIN reading_state s ON s.node_id=n.id WHERE n.id=?',
    )
    .get(id);
  assert.deepEqual({ ...row }, { kind, title: '手动标题', study_ready: 1, push_ready: 1, enabled, eligible: 1 });
  assert.equal(db.query('SELECT COALESCE(SUM(total),0) n FROM reading_due_day_totals').get().n, enabled);
  assert.equal(db.query('SELECT COALESCE(SUM(total),0) n FROM review_due_day_totals').get().n, 0);
}
for (const mode of ['active', 'hold', 'off', 'dismiss']) {
  test('空白卡双向改型、清空、重开保留排程与推送状态 ' + mode, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'blank-kind-'));
    let db = new Repository(dir);
    t.after(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    });
    let s = await createService(db);
    const parentId = db.create({ kind: 'folder', title: '目录' }).node.id;
    await s.hierarchyChanged();
    const id = db.create({ kind: 'topic', parentId, title: '手动标题' }).node.id;
    s.register(id);
    if (mode === 'hold') s.setHold(id, true);
    if (mode === 'off') s.setPushEnabled(id, false);
    if (mode === 'dismiss') {
      const { sessionId, item } = s.startDeck(parentId, 'reading');
      s.grade({ sessionId, token: item.token, revision: item.revision, action: 'dismiss' });
    }
    const enabled = Number(mode === 'active');
    const due = () => db.query('SELECT due_at FROM reading_state WHERE node_id=?').get(id).due_at;
    const before = due();
    for (const kind of ['cloze', 'material', 'topic']) {
      s.changeKind(id, kind);
      verify(db, id, kind, enabled);
      assert.equal(due(), before);
      assert.equal(s.folderCounts()[parentId].readingDue, enabled);
      assert.equal(s.startDeck(parentId, 'reading').item?.id, enabled ? id : undefined);
      if (mode === 'hold')
        assert.equal(db.query("SELECT COUNT(*) n FROM node_tags WHERE node_id=? AND tag='hold'").get(id).n, 1);
      db.save({ id, revision: db.getNode(id).revision, content: '', answer: '' });
      verify(db, id, kind, enabled);
    }
    db.close();
    db = new Repository(dir);
    s = await createService(db);
    verify(db, id, 'topic', enabled);
    assert.equal(s.startDeck(parentId, 'reading').item?.id, enabled ? id : undefined);
  });
}
test('内容同步空白卡改型保留接收端的待办开关', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'blank-sync-'));
  const a = new Repository(join(dir, 'a')),
    b = new Repository(join(dir, 'b'));
  t.after(() => {
    a.close();
    b.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const base = { sourceId: null, content: '', answer: '', anchor: null, position: 1 };
  for (const db of [a, b])
    db.importData(
      [
        { ...base, id: '10', parentId: null, title: '目录', kind: 'folder' },
        { ...base, id: '101', parentId: '10', title: '手动标题', kind: 'topic' },
      ],
      'blank-sync',
    );
  const sa = await createService(a),
    sb = await createService(b);
  sa.register('101');
  sb.register('101');
  const send = new ContentJournal(a),
    recv = new ContentJournal(b);
  send.captureDirty();
  recv.captureDirty();
  for (const kind of ['cloze', 'material', 'topic']) {
    if (kind === 'material') sb.setPushEnabled('101', false);
    sa.changeKind('101', kind);
    recv.receive(send.captureDirty());
    assert.equal(recv.apply('101').status, 'applied');
    verify(b, '101', kind, Number(kind === 'cloze'));
  }
});
