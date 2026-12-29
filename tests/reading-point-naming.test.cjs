/** 回归测试：桌面阅读点即时命名与保存路径共用共享 Rust `uniqueName`（同卡跨区顺延、改名排除自身、事件携带最终名称）。 */
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { buildSync } = require('esbuild');
const { openLibraryV48, StudyService } = require('../dist/storage-test.cjs');

const bundled = (() => {
  const code = buildSync({
    stdin: {
      contents: [
        "export { WORKER_ACTION_HANDLERS as handlers } from './worker/handlers';",
        "export { exchangeReadingPoints as exchange } from './sync/content-sync';",
        "export { callRustDomain } from './core/rust-core';",
        "export { addReadingPoint, renameReadingPoint, acceptReadingPointNames, listReadingPoints, readingPointExtension } from './ui/editor/reading-points';",
        "export { tableLayoutScope } from './ui/editor/widgets/table-layout';",
        "export { EditorState } from '@codemirror/state';",
        "export { history, undo, undoDepth } from '@codemirror/commands';",
      ].join('\n'),
      resolveDir: resolve(__dirname, '../src'),
      loader: 'ts',
    },
    platform: 'node',
    format: 'cjs',
    external: ['electron', 'sharp'],
    loader: { '.md': 'text' },
    bundle: true,
    write: false,
  }).outputFiles[0].text;
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', code)(mod, mod.exports, require);
  return mod.exports;
})();

const {
  handlers,
  exchange,
  callRustDomain,
  tableLayoutScope,
  EditorState,
  history,
  undo,
  undoDepth,
  addReadingPoint,
  acceptReadingPointNames,
  listReadingPoints,
  readingPointExtension,
  renameReadingPoint,
} = bundled;

function editorHarness(doc, points = [], scope) {
  let state = EditorState.create({
    doc,
    extensions: [
      history(),
      ...(scope ? [tableLayoutScope.of(scope)] : []),
      readingPointExtension({ points, visible: true, flashingId: null }),
    ],
  });
  return {
    get state() {
      return state;
    },
    dispatch(...specs) {
      const tr = specs.length === 1 && specs[0] && specs[0].startState ? specs[0] : state.update(...specs);
      state = tr.state;
      return tr;
    },
  };
}

function lineRange(editor, lineNumber) {
  const line = editor.state.doc.line(lineNumber);
  return { from: line.from, to: line.to };
}

test('桌面编辑器即时命名经桥接使用共享 Rust 规则：同卡跨题面/答案区顺延，改名排除自身', t => {
  const calls = [];
  const previousWindow = globalThis.window;
  globalThis.window = {
    reading: {
      readingPointName(desired, existing) {
        calls.push([desired, [...existing]]);
        return callRustDomain('uniqueName', { desired, existing: [...existing], maxLength: 120 });
      },
    },
  };
  t.after(() => {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  });

  const question = editorHarness('题面第一段\n题面第二段', [], 'card-1.question');
  const answer = editorHarness('答案第一段\n答案第二段', [], 'card-1.answer');
  const q1 = addReadingPoint(question, { id: 'q1', name: '重点', ...lineRange(question, 1) });
  const a1 = addReadingPoint(answer, { id: 'a1', name: '重点', ...lineRange(answer, 1) });
  assert.equal(q1.name, '重点');
  assert.equal(a1.name, '重点(2)', '同卡答案区新增同名阅读点须顺延编号');
  assert.ok(calls.some(([, existing]) => existing.includes('重点')), '桥接应收到同卡已有名称');

  // 改名遇到同卡另一区已有名称顺延，自身旧名不占用编号；改为自身当前名称保持不变。
  assert.equal(renameReadingPoint(answer, 'a1', '重点'), true);
  assert.equal(listReadingPoints(answer.state)[0].name, '重点(2)');
  assert.equal(renameReadingPoint(question, 'q1', '重点'), true);
  assert.equal(listReadingPoints(question.state)[0].name, '重点');
  assert.equal(renameReadingPoint(answer, 'a1', '重点(2)'), true);
  assert.equal(listReadingPoints(answer.state)[0].name, '重点(2)');
  const a2 = addReadingPoint(answer, { id: 'a2', name: '重点', ...lineRange(answer, 2) });
  assert.equal(a2.name, '重点(3)');
});

test('无桥接环境直接调用共享 Rust 核心，超长名称按 UTF-16 码元在 120 内编号', () => {
  const editor = editorHarness('第一段\n第二段');
  const longName = `${'书'.repeat(119)}ab`;
  const first = addReadingPoint(editor, { id: 'l1', name: longName, ...lineRange(editor, 1) });
  const second = addReadingPoint(editor, { id: 'l2', name: longName, ...lineRange(editor, 2) });
  assert.equal(first.name, `${'书'.repeat(119)}a`);
  assert.equal(second.name, `${'书'.repeat(117)}(2)`);
  assert.equal(second.name.length, 120);
});

test('编辑器接受已落库最终名按 id 与旧名匹配回显，保留其他输入与范围，不改正文也不新增历史', () => {
  const doc = '第一段重点内容\n第二段旧名内容\n第三段新输入内容';
  const editor = editorHarness(doc, [
    { id: 'p1', name: '重点', ranges: [{ start: 0, end: 2 }, { start: 3, end: 5 }] },
    { id: 'p2', name: '旧名', ranges: [{ start: 8, end: 10 }] },
    { id: 'p3', name: '新输入', ranges: [{ start: 14, end: 17 }] },
  ]);
  editor.dispatch({ changes: { from: editor.state.doc.length, insert: '（补充）' }, userEvent: 'input' });
  editor.dispatch({ selection: { anchor: 1, head: 4 } });
  const beforeDoc = editor.state.doc.toString();
  const beforeSelection = { from: editor.state.selection.main.from, to: editor.state.selection.main.to };
  const beforePoints = listReadingPoints(editor.state);
  const depth = undoDepth(editor.state);

  acceptReadingPointNames(editor, [
    { id: 'p1', before: '重点', name: '重点(2)' },
    { id: 'p2', before: '过期旧名', name: '不应覆盖' },
    { id: 'p3', before: '旧名', name: '不应覆盖' },
    { id: 'missing', before: '旧名', name: '不应新增' },
  ]);

  const after = listReadingPoints(editor.state);
  assert.deepEqual(
    after.map(point => point.id),
    ['p1', 'p2', 'p3'],
  );
  assert.equal(after[0].name, '重点(2)');
  assert.deepEqual(after[0].ranges, beforePoints[0].ranges);
  assert.equal(after[1].name, '旧名', '旧名不匹配时保留当前输入');
  assert.deepEqual(after[1].ranges, beforePoints[1].ranges);
  assert.equal(after[2].name, '新输入');
  assert.deepEqual(after[2].ranges, beforePoints[2].ranges);
  assert.equal(editor.state.doc.toString(), beforeDoc, '回显不得修改正文');
  assert.deepEqual(
    { from: editor.state.selection.main.from, to: editor.state.selection.main.to },
    beforeSelection,
  );
  assert.equal(undoDepth(editor.state), depth, '回显不得新增撤销历史');
  assert.equal(undo(editor), true);
  assert.equal(editor.state.doc.toString(), doc, '撤销仍回到回显前的正文');
  assert.equal(listReadingPoints(editor.state)[0].name, '重点(2)', '撤销不回滚已接受的最终名');
});

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'kn-point-naming-'));
  const db = (await openLibraryV48(join(root, 'db'), join(root, 'bak'), Date.now())).repository;
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const study = await StudyService.create(db);
  const parentId = db.create({ kind: 'folder', title: 'root' }).node.id;
  const id = db.create({ kind: 'cloze', title: 'test', parentId, content: 'front', answer: 'answer' }).node.id;
  study.register(id);
  const ctx = { repository: db, study, ops: { scheduleFtsFlush() {} }, directory: { invalidate() {} } };
  const key = 'cardReadingPoints:' + id;
  const act = (name, payload) => handlers[name](ctx, payload, payload);
  const proof = () => ({ before: db.getSetting(key), revision: db.getNode(id).revision });
  const point = (pointId, name, section) => ({ id: pointId, name, section, ranges: [{ start: 0, end: 2 }] });
  return { act, db, id, key, proof, point, sync: () => exchange(db, id) };
}

test('保存落库路径改名按共享 Rust 规则顺延并排除自身，同步事件携带最终名称', async t => {
  const { act, db, id, key, proof, point, sync } = await fixture(t);
  act('settingSet', {
    key,
    value: [point('p1', '重点', 'question'), point('p2', '旧名', 'answer')],
  });
  act('save', {
    id,
    content: 'front',
    answer: 'answer',
    revision: proof().revision,
    readingPointChange: { ...proof(), value: [point('p1', '重点', 'question'), point('p2', '重点', 'answer')] },
  });
  assert.deepEqual(
    db.getSetting(key).map(item => item.name),
    ['重点', '重点(2)'],
  );
  assert.equal(sync().events.at(-1).value.name, '重点(2)');

  // 改名撞上已有数字后缀，从下一号继续。
  act('save', {
    id,
    content: 'front',
    answer: 'answer',
    revision: proof().revision,
    readingPointChange: {
      ...proof(),
      value: [point('p1', '重点(2)', 'question'), point('p2', '重点(2)', 'answer')],
    },
  });
  assert.deepEqual(
    db.getSetting(key).map(item => item.name),
    ['重点(3)', '重点(2)'],
  );
  assert.deepEqual(
    sync().events.slice(-2).map(item => item.value.name),
    ['重点(2)', '重点(3)'],
  );
});

test('首次保存落库时同卡新建重名阅读点由共享 Rust 顺延编号', async t => {
  const { act, db, id, key, point, sync } = await fixture(t);
  const revision = db.getNode(id).revision;
  act('save', {
    id,
    content: 'front',
    answer: 'answer',
    revision,
    readingPointChange: {
      value: [point('n1', '重点', 'question'), point('n2', '重点', 'answer')],
    },
  });
  assert.deepEqual(
    db.getSetting(key).map(item => item.name),
    ['重点', '重点(2)'],
  );
  assert.deepEqual(
    sync().events.map(item => item.value.name),
    ['重点', '重点(2)'],
  );
});

test('settingSet 在已有点上新增同名点按共享规则顺延，落库与同步均使用最终名称', async t => {
  const { act, db, key, proof, point, sync } = await fixture(t);
  act('settingSet', {
    key,
    value: [point('p1', '重点', 'question')],
  });
  const current = proof();
  act('settingSet', {
    key,
    ...current,
    value: [point('p1', '重点', 'question'), point('p2', '重点', 'answer')],
  });
  assert.deepEqual(
    db.getSetting(key).map(item => item.name),
    ['重点', '重点(2)'],
  );
  const events = sync().events;
  assert.deepEqual(
    events.map(item => item.value?.name),
    ['重点', '重点(2)'],
  );
  assert.equal(events.at(-1).point, 'p2');
});

test('save 在已有点上新增同名点按共享规则顺延，落库与同步均使用最终名称', async t => {
  const { act, db, id, key, proof, point, sync } = await fixture(t);
  act('settingSet', {
    key,
    value: [point('p1', '重点', 'question')],
  });
  const current = proof();
  act('save', {
    id,
    content: 'front',
    answer: 'answer',
    revision: current.revision,
    readingPointChange: {
      ...current,
      value: [point('p1', '重点', 'question'), point('p2', '重点', 'answer')],
    },
  });
  assert.deepEqual(
    db.getSetting(key).map(item => item.name),
    ['重点', '重点(2)'],
  );
  const events = sync().events;
  assert.deepEqual(
    events.map(item => item.value?.name),
    ['重点', '重点(2)'],
  );
  assert.equal(events.at(-1).point, 'p2');
});
