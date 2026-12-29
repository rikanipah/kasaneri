const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { buildSync } = require('esbuild');
const { Repository, StudyService, openLibraryV48 } = require('../dist/storage-test.cjs');

const scratch = mkdtempSync(join(tmpdir(), 'kn-e02-save-queue-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));

const outfile = join(scratch, 'save-queue.cjs');
buildSync({
  stdin: {
    contents: [
      "export { ReadingPointSaves } from './ui/workspace/reading-point-saves';",
      "export { WorkspaceEditor } from './ui/workspace/workspace-editor';",
      "export { cardDocuments } from './core/attachment-document';",
      "export { readingPointsSettingKey, normalizeStoredReadingPoints } from './ui/editor/reading-point-store';",
      "export { WORKER_ACTION_HANDLERS as handlers } from './worker/handlers';",
    ].join('\n'),
    resolveDir: join(__dirname, '../src'),
  },
  platform: 'node',
  format: 'cjs',
  bundle: true,
  external: ['electron', 'sharp'],
  loader: { '.md': 'text' },
  outfile,
});
const { ReadingPointSaves, WorkspaceEditor, cardDocuments, readingPointsSettingKey, normalizeStoredReadingPoints, handlers } =
  require(outfile);

function createEditorStub(initialPending = false, anchors = []) {
  return {
    hasPendingChange: initialPending,
    flushCount: 0,
    view: { composing: false },
    flushPendingChange() {
      this.flushCount++;
      this.hasPendingChange = false;
    },
    anchorRangesForSave() {
      return anchors;
    },
    listReadingPoints() {
      return [];
    },
    snapshot() {
      return null;
    },
    destroy() {},
  };
}

test('02-01 延迟首次写入期间继续输入并改点位且触发切卡：串行提交、无重复修订号、新点位不被清掉且重开同版', async () => {
  const dir = join(scratch, 'serial-db');
  const { repository: db } = await openLibraryV48(dir, join(scratch, 'serial-bak'), Date.now());
  try {
    const folder = db.create({ kind: 'folder', title: 'F' }).node.id;
    const study = await StudyService.create(db);
    const note = db.create({
      kind: 'cloze',
      parentId: folder,
      title: 'Card',
      content: '初始正文',
      answer: '初始答案',
    }).node;
    study.register(note.id);
    const key = readingPointsSettingKey(note.id);
    const answerPoint = { section: 'answer', id: 'ans-1', name: '答案点', ranges: [{ start: 0, end: 2 }] };
    db.setSetting(key, [answerPoint]);

    const draft = {
      note: { ...note },
      content: '第一轮改文',
      answer: note.answer,
      savedContent: note.content,
      savedAnswer: note.answer,
      documents: cardDocuments('第一轮改文', note.answer),
    };
    const q1 = { section: 'question', id: 'q-1', name: '点一', ranges: [{ start: 0, end: 2 }] };
    const q2 = { section: 'question', id: 'q-2', name: '点二', ranges: [{ start: 2, end: 5 }] };

    const submittedRevisions = [];
    let releaseFirstSave;
    const firstSaveGate = new Promise(resolve => {
      releaseFirstSave = resolve;
    });
    let callCount = 0;

    const request = async (action, payload) => {
      if (action === 'save') {
        submittedRevisions.push(payload.revision);
        callCount++;
        if (callCount === 1) await firstSaveGate;
      }
      return handlers[action]({ repository: db, study, ops: { scheduleFtsFlush() {} } }, payload, payload);
    };

    const qEditor = createEditorStub(false, []);
    let savedCallbacks = 0;
    const ws = new WorkspaceEditor(
      {},
      {
        drafts: {
          request,
          onSaved: () => savedCallbacks++,
          onAutosave() {},
          onChange() {},
        },
        view: { onError() {}, onLeaveCard() {}, writeSplit: async () => {} },
        outline: { onAddReadingPoint() {}, refresh() {} },
        navigation: { onNavigate() {}, onNavigateChoice() {} },
        selection: { onAnchorContext() {}, onSelectionContext() {}, onSelectionDrag() {} },
        attachments: { onInsertMenu() {}, onAttachments() {}, onImageContext() {} },
      },
    );

    ws.activeDraft = draft;
    ws.drafts.set(note.id, draft);
    // 故意不挂 answer 编辑器，验证隐藏答案区阅读点保护
    ws.activeEditors = { question: qEditor };
    ws.pointSaves.baseline.set(draft, db.getSetting(key));
    ws.pointSaves.pending.set(draft, [q1]);
    assert.equal(ws.hasPendingCurrentEdits, true);
    assert.equal(ws.hasPendingEdits, true);

    // 1) 发起第一次保存（被阻塞在写盘）
    const firstSave = ws.save();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(submittedRevisions, [note.revision]);

    // 2) 写盘期间继续改正文与点位，并模拟用户切卡并发调用 save()
    draft.content = '第二轮改文';
    draft.documents = cardDocuments('第二轮改文', note.answer);
    ws.pointSaves.pending.set(draft, [q1, q2]);
    const switchSave = ws.save();

    // 放行首次写盘：应自动续写第二轮，且不重复提交相同修订号
    releaseFirstSave();
    await Promise.all([firstSave, switchSave]);

    assert.deepEqual(submittedRevisions, [note.revision, note.revision + 1]);
    assert.equal(ws.hasPendingCurrentEdits, false);
    assert.equal(ws.hasPendingEdits, false);
    assert.equal(savedCallbacks, 1);

    // 关闭重开数据库：正文、答案、隐藏答案区点位与两处题面点位同版一致
    db.close();
    const reopened = new Repository(dir);
    try {
      const live = reopened.getNode(note.id);
      assert.equal(live.content, '第二轮改文');
      assert.equal(live.answer, '初始答案');
      assert.equal(live.revision, note.revision + 2);
      const pts = normalizeStoredReadingPoints(reopened.getSetting(key));
      assert.deepEqual(
        pts.map(p => `${p.section}:${p.id}`).sort(),
        ['answer:ans-1', 'question:q-1', 'question:q-2'],
      );
    } finally {
      reopened.close();
    }
  } finally {
    try {
      db.close();
    } catch {}
  }
});

test('02-01 两条写入路径（settingSet 与 save）分别失败后保留草稿与点位，重试成功且 lockCardMove 不漏检未存点位', async () => {
  const dir = join(scratch, 'retry-db');
  const { repository: db } = await openLibraryV48(dir, join(scratch, 'retry-bak'), Date.now());
  try {
    const folder = db.create({ kind: 'folder', title: 'F' }).node.id;
    const study = await StudyService.create(db);
    const note = db.create({ kind: 'topic', parentId: folder, title: 'T', content: '原文', answer: '' }).node;
    study.register(note.id);
    const key = readingPointsSettingKey(note.id);

    const draft = {
      note: { ...note },
      content: note.content,
      answer: note.answer,
      savedContent: note.content,
      savedAnswer: note.answer,
      documents: cardDocuments(note.content, note.answer),
    };
    const pOnly = { section: 'question', id: 'p-only', name: '仅点位', ranges: [{ start: 0, end: 2 }] };

    let failSettingSet = true;
    let failSave = true;
    const calls = [];
    const request = async (action, payload) => {
      calls.push({ action, revision: payload.revision });
      if (action === 'settingSet' && failSettingSet) throw Error('setting write failed');
      if (action === 'save' && failSave) throw Error('text write failed');
      return handlers[action]({ repository: db, study, ops: { scheduleFtsFlush() {} } }, payload, payload);
    };

    const ws = new WorkspaceEditor(
      {},
      {
        drafts: { request, onSaved() {}, onAutosave() {}, onChange() {} },
        view: { onError() {}, onLeaveCard() {}, writeSplit: async () => {} },
        outline: { onAddReadingPoint() {}, refresh() {} },
        navigation: { onNavigate() {}, onNavigateChoice() {} },
        selection: { onAnchorContext() {}, onSelectionContext() {}, onSelectionDrag() {} },
        attachments: { onInsertMenu() {}, onAttachments() {}, onImageContext() {} },
      },
    );
    ws.activeDraft = draft;
    ws.drafts.set(note.id, draft);
    ws.activeEditors = { question: createEditorStub() };
    ws.pointSaves.baseline.set(draft, null);
    ws.pointSaves.pending.set(draft, [pOnly]);

    // 路径 1：仅改阅读点走 settingSet，失败保留待存点位
    await assert.rejects(() => ws.save(), /setting write failed/);
    assert.equal(ws.saveFailures, 1);
    assert.equal(ws.hasPendingCurrentEdits, true);
    assert.equal(ws.hasPendingEdits, true);
    assert.equal(ws.pointSaves.hasPendingWrite(draft), true);

    // 验证未挂载缓存草稿仅有未存阅读点时，lockCardMove 也会拦住移除
    ws.activeDraft = null;
    const lease = ws.lockCardMove([note.id], () => {});
    assert.ok(lease);
    assert.equal(await lease.save(), false, '缓存草稿存在未保存阅读点时不得允许移除');
    lease.release();
    ws.activeDraft = draft;

    // 重试路径 1 成功：baseline 推进，hasPendingEdits 清零
    failSettingSet = false;
    await ws.save();
    assert.equal(ws.hasPendingEdits, false);
    assert.equal(normalizeStoredReadingPoints(db.getSetting(key)).length, 1);

    // 路径 2：改正文 + 改点位走 save，失败保留草稿与原修订号
    draft.content = '新正文';
    draft.documents = cardDocuments('新正文', '');
    const pBoth = { section: 'question', id: 'p-both', name: '合存', ranges: [{ start: 0, end: 3 }] };
    ws.pointSaves.pending.set(draft, [pBoth]);

    await assert.rejects(() => ws.save(), /卡片未能保存/);
    assert.equal(ws.saveFailures, 2);
    assert.equal(ws.hasPendingEdits, true);
    assert.equal(draft.note.revision, note.revision);
    assert.equal(draft.savedContent, '原文');

    // transferPending：同修订号重挂草稿不丢未保存阅读点
    const cloned = { ...draft, note: { ...draft.note } };
    const transferred = ws.pointSaves.transferPending(draft, cloned);
    assert.equal(transferred?.[0].id, 'p-both');
    assert.equal(ws.pointSaves.hasPendingWrite(cloned), true);
    ws.activeDraft = cloned;
    ws.drafts.set(note.id, cloned);
    ws.pointSaves.baseline.set(cloned, db.getSetting(key));

    // 重试路径 2 成功：正文与点位同事务落盘
    failSave = false;
    await ws.save();
    assert.equal(ws.hasPendingEdits, false);
    assert.equal(db.getNode(note.id).content, '新正文');
    assert.equal(db.getNode(note.id).revision, note.revision + 1);
    assert.deepEqual(
      normalizeStoredReadingPoints(db.getSetting(key)).map(p => p.id),
      ['p-both'],
    );
  } finally {
    try {
      db.close();
    } catch {}
  }
});
