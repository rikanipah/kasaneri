// V48 改型回待办时重取新卡快照并防止旧撤销覆盖后续变化。
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { openLibraryV48, StudyService } = require('../dist/storage-test.cjs');

for (const kind of ['topic', 'material']) {
  test('复习检测卡转 ' + kind + ' 应在转型时重取待办初值 12，后续全局变更不追溯', async t => {
    const root = mkdtempSync(join(tmpdir(), 'v48-origin-'));
    const now = +new Date(2026, 11, 16, 9);
    let db;
    t.after(() => {
      db?.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    });
    db = (await openLibraryV48(join(root, 'test'), join(root, 'backup'), now)).repository;
    assert.equal(db.ascendingTodoPriority, true);
    const study = await StudyService.create(db, () => now);
    const parentId = db.create({ kind: 'folder', title: 'folder' }).node.id;
    await study.hierarchyChanged();
    async function defaults(n) {
      const cfg = study.config();
      await study.saveConfig({
        ...cfg,
        settings: {
          ...cfg.settings, dayStartHour: 4, newCardWaitDays: 0, readingFuzz: false,
          readingInitialDays: n, readingPendingDays: n, readingLaterDays: n,
        },
      });
    }
    await defaults(3);
    const id = db.create({ parentId, kind: 'cloze', title: 'test' }).node.id;
    study.register(id);
    study.setEnabled(id, true);
    const origin = () => db.getSetting('todoOrigin:' + id);
    const old = origin();
    assert.equal(old.read, 3);
    await defaults(12);
    const change = study.changeKind(id, kind);
    const after = origin();
    await defaults(20);
    const { item } = study.start(null, 'reading');
    const due = n => +new Date(2026, 11, 16 + n, 4);
    assert.equal(item.pushPreview.read, due(12));
    assert.equal(item.pushPreview.later, due(12));
    assert.equal(after.read, 12);
    assert.equal(after.pending, 12);
    assert.equal(after.paused, false);
    db.setSetting('todoOrigin:' + id, { ...after, read: 4 });
    assert.throws(() => study.undoChangeKind(change.kindChangeUndo), /卡片已变化/);
    assert.equal(db.getNode(id).kind, kind);
    assert.equal(origin().read, 4);
    db.setSetting('todoOrigin:' + id, after);
    assert.throws(() => study.undoChangeKind({ ...change.kindChangeUndo, todoTransitionId: 'bad' }), /卡片已变化/);
    study.undoChangeKind(change.kindChangeUndo);
    assert.deepEqual(origin(), old);
    assert.equal(study.nodeState(id).reviewEnabled, true);
    // 升级前已进入复习的卡可能没有任何待办快照。撤销后不能生成假的旧值。
    db.query('DELETE FROM settings WHERE key=?').run('todoOrigin:' + id);
    const again = study.changeKind(id, kind);
    assert.equal(origin().read, 20);
    study.undoChangeKind(again.kindChangeUndo);
    assert.equal(origin() ?? null, null);
    const last = study.changeKind(id, kind);
    const count = () => db.query('SELECT COUNT(*) n FROM temp.kind_todo_undo WHERE node_id=?').get(id).n;
    assert.equal(count(), 1);
    study.clearMemoryHistory(id);
    assert.equal(count(), 0);
    assert.throws(() => study.undoChangeKind(last.kindChangeUndo), /清除算法数据/);
  });
}
