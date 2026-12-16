const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  EditorState,
  addReadingPoint,
  attachmentCharacter,
  attachmentField,
  clearReadingPointFlash,
  clipboardAttachmentType,
  copyEditorObjects,
  defaultReadingPointName,
  flashingReadingPointId,
  history,
  invertedEffects,
  isReadingPointVisible,
  isolateHistory,
  listReadingPoints,
  locateReadingPoint,
  pasteEditorObjects,
  readingPointExtension,
  redo,
  removeReadingPoint,
  renameReadingPoint,
  setAttachmentObjects,
  setReadingPointVisibility,
  undo,
  validAttachmentDocument,
  visibleReadingPoints,
} = require('../dist/storage-test.cjs');

const VALID_ASSET_ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
const VALID_BOX_ID = '11111111-2222-3333-4444-555555555555';

function createEditorHarness({ doc = '', objects = [], readingPoints = [], visible = true, selection } = {}) {
  let state = EditorState.create({
    doc,
    selection,
    extensions: [
      history(),
      readingPointExtension({ points: readingPoints, visible, flashingId: null }),
      attachmentField.init(() => objects),
      invertedEffects.of(tr =>
        tr.startState.field(attachmentField) !== tr.state.field(attachmentField)
          ? [setAttachmentObjects.of(tr.startState.field(attachmentField))]
          : [],
      ),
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

function createClipboardEvent(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    clipboardData: {
      setData(type, value) {
        store.set(type, String(value));
      },
      getData(type) {
        return store.get(type) ?? '';
      },
      keys() {
        return [...store.keys()];
      },
    },
  };
}

test('合同1.1：阅读点仅主动创建，默认取段首并去除前导 Markdown 标记，普通打字/选字/制卡不自动生成', () => {
  const editor = createEditorHarness({
    doc: '### > - [x] 第一段核心推导说明\n第二段普通正文',
  });

  // 普通打字、选字、模拟制卡选区均不得自动生成阅读点
  editor.dispatch({ changes: { from: editor.state.doc.length, insert: '追加打字' }, userEvent: 'input.type' });
  editor.dispatch({ selection: { anchor: 0, head: 10 }, userEvent: 'select' });
  assert.equal(listReadingPoints(editor.state).length, 0);

  // 显式命令在第一段主动创建（不传自定义名，自动去前导 Markdown 标记）
  editor.dispatch({ selection: { anchor: 12, head: 12 } });
  const created = addReadingPoint(editor);
  assert.ok(created);
  assert.equal(created.name, '第一段核心推导说明');
  assert.equal(defaultReadingPointName('## > 1. **重点概念**说明'), '重点概念**说明');
  assert.equal(listReadingPoints(editor.state).length, 1);
  assert.equal(editor.state.field(attachmentField).length, 0, '阅读点归属锚点层，不得写入 attachmentField');

  // 显式重命名与删除
  assert.equal(renameReadingPoint(editor, created.id, '自定义名称'), true);
  assert.equal(listReadingPoints(editor.state)[0].name, '自定义名称');
  assert.equal(removeReadingPoint(editor, created.id), true);
  assert.equal(listReadingPoints(editor.state).length, 0);
});

test('合同1.2：编辑跟随、名称稳定与同卡重复段落互不串位', () => {
  const doc = ['第一段引言内容', '相同段落示例', '第三段过渡说明文字', '第四段补充细节', '相同段落示例'].join('\n');
  const editor = createEditorHarness({ doc });

  const line2 = editor.state.doc.line(2);
  const line5 = editor.state.doc.line(5);
  const p1 = addReadingPoint(editor, { id: 'rp-dup-1', from: line2.from, to: line2.to });
  const p2 = addReadingPoint(editor, { id: 'rp-dup-2', name: '尾部重复段', from: line5.from, to: line5.to });
  assert.equal(p1.name, '相同段落示例');
  assert.equal(p2.name, '尾部重复段');

  // 1) 在第 1 段前插入 8 个字；2) 在第 2 段中间插入 4 个字；3) 删除第 3 段中间 4 个字
  const line3 = editor.state.doc.line(3);
  editor.dispatch({
    changes: [
      { from: 0, to: 0, insert: '前置新增内容——' },
      { from: line2.from + 2, to: line2.from + 2, insert: '（插字）' },
      { from: line3.from + 3, to: line3.from + 7, insert: '' },
    ],
    userEvent: 'input',
  });

  const points = listReadingPoints(editor.state);
  assert.equal(points.length, 2);

  const afterP1 = points.find(item => item.id === 'rp-dup-1');
  const afterP2 = points.find(item => item.id === 'rp-dup-2');
  assert.ok(afterP1 && afterP2);

  // 第 2 段内插字按 anchors.ts 规则拆成两段继续锁定原文字符，且不改写已创建的默认名称
  assert.equal(afterP1.name, '相同段落示例');
  assert.equal(
    afterP1.ranges.map(r => editor.state.doc.sliceString(r.start, r.end)).join(''),
    '相同段落示例',
  );
  assert.equal(editor.state.doc.lineAt(afterP1.ranges[0].start).number, 2);

  // 第 5 段精确平移，不与第 2 段串位，名称保持不变
  assert.equal(afterP2.name, '尾部重复段');
  assert.equal(afterP2.ranges.length, 1);
  assert.equal(editor.state.doc.sliceString(afterP2.ranges[0].start, afterP2.ranges[0].end), '相同段落示例');
  assert.equal(editor.state.doc.lineAt(afterP2.ranges[0].start).number, 5);
  assert.ok(afterP1.ranges[afterP1.ranges.length - 1].end < afterP2.ranges[0].start);

  // 修改第 2 段开头文字也不自动改写自定义或默认阅读点名称
  assert.equal(renameReadingPoint(editor, 'rp-dup-1', '核心推导'), true);
  const newLine2 = editor.state.doc.line(2);
  editor.dispatch({ changes: { from: newLine2.from, to: newLine2.from + 1, insert: '改' }, userEvent: 'input' });
  assert.equal(listReadingPoints(editor.state).find(item => item.id === 'rp-dup-1').name, '核心推导');
});

test('合同1.3：整段删除与整段剪切移除阅读点，真实 CodeMirror undo 原子恢复正文、原区间与原名称', () => {
  const validObject = {
    at: 0,
    embed: {
      assetId: VALID_ASSET_ID,
      display: '320',
      name: 'demo.png',
      boxes: [{ id: VALID_BOX_ID, x: 0.1, y: 0.2, width: 0.3, height: 0.25 }],
      mask: null,
    },
  };
  const doc = `第一段正文\n第二段关键反例说明${attachmentCharacter}\n第三段结尾`;
  const attachmentPos = doc.indexOf(attachmentCharacter);
  validObject.at = attachmentPos;
  assert.equal(validAttachmentDocument({ text: doc, objects: [validObject] }), true);

  const editor = createEditorHarness({ doc, objects: [validObject] });
  const line2 = editor.state.doc.line(2);
  const originalMark = addReadingPoint(editor, {
    id: 'rp-del-1',
    name: '重点反例',
    from: line2.from,
    to: line2.to,
  });
  assert.deepEqual(originalMark.ranges, [{ start: line2.from, end: line2.to }]);

  // 1) 整段删除第 2 段 -> 阅读点一并移除
  editor.dispatch({
    changes: { from: line2.from, to: line2.to + 1, insert: '' },
    userEvent: 'delete',
    annotations: isolateHistory.of('full'),
  });
  assert.equal(editor.state.doc.toString(), '第一段正文\n第三段结尾');
  assert.equal(listReadingPoints(editor.state).length, 0);

  // 真实 CodeMirror undo -> 正文、原区间与原名称原子一并恢复
  assert.equal(undo(editor), true);
  assert.equal(editor.state.doc.toString(), doc);
  assert.deepEqual(listReadingPoints(editor.state), [
    { id: 'rp-del-1', name: '重点反例', ranges: [{ start: line2.from, end: line2.to }] },
  ]);

  // 2) 整段剪切第 2 段（通过真实 copyEditorObjects(..., cut=true)）-> 阅读点一并移除
  editor.dispatch({ selection: { anchor: line2.from, head: line2.to + 1 } });
  const cutEvent = createClipboardEvent();
  assert.equal(copyEditorObjects(editor, cutEvent, true), true);
  assert.equal(cutEvent.defaultPrevented, true);
  assert.equal(editor.state.doc.toString(), '第一段正文\n第三段结尾');
  assert.equal(listReadingPoints(editor.state).length, 0);
  assert.equal(editor.state.field(attachmentField).length, 0);

  // 真实 CodeMirror undo 撤销剪切 -> 正文、原区间与原名称原子恢复，redo 再次移除
  assert.equal(undo(editor), true);
  assert.equal(editor.state.doc.toString(), doc);
  assert.deepEqual(listReadingPoints(editor.state), [
    { id: 'rp-del-1', name: '重点反例', ranges: [{ start: line2.from, end: line2.to }] },
  ]);
  assert.equal(redo(editor), true);
  assert.equal(listReadingPoints(editor.state).length, 0);
  assert.equal(undo(editor), true);
  assert.equal(listReadingPoints(editor.state).length, 1);
});

test('合同1.4：关闭高亮显隐开关后阅读点列表仍完整可读，并支持定位与临时突出显示状态', () => {
  const editor = createEditorHarness({ doc: '第一段\n第二段目标位置\n第三段' });
  const line1 = editor.state.doc.line(1);
  const line2 = editor.state.doc.line(2);
  addReadingPoint(editor, { id: 'rp-vis-1', name: '首段点', from: line1.from, to: line1.to });
  addReadingPoint(editor, { id: 'rp-vis-2', name: '目标点', from: line2.from, to: line2.to });

  assert.equal(isReadingPointVisible(editor.state), true);
  assert.equal(visibleReadingPoints(editor.state).length, 2);

  // 关闭阅读点高亮显示开关
  assert.equal(setReadingPointVisibility(editor, false), true);
  assert.equal(isReadingPointVisible(editor.state), false);
  assert.equal(visibleReadingPoints(editor.state).length, 0, '关闭开关后正文不展示常驻阅读点高亮');
  assert.equal(listReadingPoints(editor.state).length, 2, '底层锚点列表仍完整可读');

  // 隐藏态下定位目标阅读点 -> 选区跳转并进入临时突出显示，且不改写显隐开关
  const located = locateReadingPoint(editor, 'rp-vis-2');
  assert.ok(located);
  assert.equal(editor.state.selection.main.from, line2.from);
  assert.equal(editor.state.selection.main.to, line2.to);
  assert.equal(isReadingPointVisible(editor.state), false);
  assert.equal(flashingReadingPointId(editor.state), 'rp-vis-2');
  assert.deepEqual(
    visibleReadingPoints(editor.state).map(p => p.id),
    ['rp-vis-2'],
  );

  // 临时突出显示结束 -> 恢复隐藏态，底层锚点仍完整保留
  assert.equal(clearReadingPointFlash(editor), true);
  assert.equal(flashingReadingPointId(editor.state), null);
  assert.equal(isReadingPointVisible(editor.state), false);
  assert.equal(visibleReadingPoints(editor.state).length, 0);
  assert.equal(listReadingPoints(editor.state).length, 2);
});

test('合同2.1：含合法附件＋正文＋阅读点的跨卡普通复制粘贴（A 原样保留，B 插入正文与合法附件且阅读点数为 0）', () => {
  const docA = `卡片A正文首段。\n${attachmentCharacter}\n卡片A尾段。`;
  const atA = docA.indexOf(attachmentCharacter);
  const validObjectA = {
    at: atA,
    embed: {
      assetId: VALID_ASSET_ID,
      display: '480',
      name: 'figure-01.png',
      boxes: [{ id: VALID_BOX_ID, x: 0.05, y: 0.1, width: 0.4, height: 0.3 }],
      mask: null,
    },
  };
  assert.equal(validAttachmentDocument({ text: docA, objects: [validObjectA] }), true);

  const editorA = createEditorHarness({ doc: docA, objects: [validObjectA] });
  const line1A = editorA.state.doc.line(1);
  addReadingPoint(editorA, { id: 'rp-card-a', name: '回看这里', from: line1A.from, to: line1A.to });

  // 在 A 全选并执行真实 copyEditorObjects(..., cut=false)
  editorA.dispatch({ selection: { anchor: 0, head: editorA.state.doc.length } });
  const copyEvent = createClipboardEvent();
  assert.equal(copyEditorObjects(editorA, copyEvent, false), true);
  assert.equal(copyEvent.defaultPrevented, true);

  // A 原样保留正文、附件与阅读点
  assert.equal(editorA.state.doc.toString(), docA);
  assert.equal(editorA.state.field(attachmentField).length, 1);
  assert.deepEqual(listReadingPoints(editorA.state), [
    { id: 'rp-card-a', name: '回看这里', ranges: [{ start: line1A.from, end: line1A.to }] },
  ]);

  // 剪贴板载荷仅含 text 与 objects，无阅读点
  const payload = JSON.parse(copyEvent.clipboardData.getData(clipboardAttachmentType));
  assert.deepEqual(Object.keys(payload).sort(), ['objects', 'text']);
  assert.equal(validAttachmentDocument(payload), true);

  // 在 B 执行真实 pasteEditorObjects
  const prefixB = '目标卡B原有正文。\n';
  const editorB = createEditorHarness({
    doc: prefixB,
    selection: { anchor: prefixB.length, head: prefixB.length },
  });
  const pasteEvent = createClipboardEvent({
    'text/plain': copyEvent.clipboardData.getData('text/plain'),
    [clipboardAttachmentType]: copyEvent.clipboardData.getData(clipboardAttachmentType),
  });
  assert.equal(pasteEditorObjects(editorB, pasteEvent), true);
  assert.equal(pasteEvent.defaultPrevented, true);

  const docB = editorB.state.doc.toString();
  const objectsB = editorB.state.field(attachmentField);
  assert.equal(docB, prefixB + docA);
  assert.equal(objectsB.length, 1);
  assert.equal(objectsB[0].at, prefixB.length + atA);
  assert.equal(objectsB[0].embed.assetId, VALID_ASSET_ID);
  assert.equal(validAttachmentDocument({ text: docB, objects: objectsB }), true);
  assert.equal(listReadingPoints(editorB.state).length, 0, '跨卡普通粘贴到 B 后阅读点数必须为 0');
});

test('合同2.2：纯文本（无附件）跨卡普通复制粘贴（A 保留阅读点，B 阅读点数为 0）', () => {
  const editorA = createEditorHarness({ doc: '纯文本第一段内容。\n纯文本第二段内容。' });
  const line1A = editorA.state.doc.line(1);
  addReadingPoint(editorA, { id: 'rp-plain-a', name: '纯文本阅读点', from: line1A.from, to: line1A.to });

  editorA.dispatch({ selection: { anchor: 0, head: editorA.state.doc.length } });
  const copyEvent = createClipboardEvent();
  // 无附件选区时 copyEditorObjects 返回 false，交由默认纯文本复制通道
  assert.equal(copyEditorObjects(editorA, copyEvent, false), false);
  assert.equal(copyEvent.defaultPrevented, false);

  const plainCopied = editorA.state.doc.sliceString(0, editorA.state.doc.length);
  const editorB = createEditorHarness({ doc: 'B原始行\n', selection: { anchor: 5, head: 5 } });
  const pasteEvent = createClipboardEvent({ 'text/plain': plainCopied });
  assert.equal(pasteEditorObjects(editorB, pasteEvent), false);

  // 走默认纯文本粘贴事务写入 B
  const { from, to } = editorB.state.selection.main;
  editorB.dispatch({
    changes: { from, to, insert: plainCopied },
    selection: { anchor: from + plainCopied.length },
    userEvent: 'input.paste',
  });

  assert.equal(listReadingPoints(editorA.state).length, 1);
  assert.equal(editorB.state.doc.toString(), 'B原始行\n' + plainCopied);
  assert.equal(listReadingPoints(editorB.state).length, 0, '纯文本粘贴不得向 B 带入任何阅读点');
});

test('合同2.3：显式白名单防污染负向合同（顶层 readingPoints、条目污染键、伪条目均零泄漏）', () => {
  const text = `合法正文\n${attachmentCharacter}\n`;
  const at = text.indexOf(attachmentCharacter);

  // 1) 注入顶层 readingPoints 与条目/embed/box 污染键
  const pollutedPayload = {
    text,
    readingPoints: [{ id: 'rp-leak', name: '偷渡阅读点', ranges: [{ start: 0, end: 4 }] }],
    extraTopLevel: true,
    objects: [
      {
        at,
        readingPoint: { id: 'rp-entry-leak', name: '条目偷渡' },
        embed: {
          assetId: VALID_ASSET_ID,
          display: '300',
          name: 'clean.png',
          readingPoint: 'embed-leak',
          boxes: [{ id: VALID_BOX_ID, x: 0.1, y: 0.1, width: 0.2, height: 0.2, readingPoint: 'box-leak' }],
          mask: null,
        },
      },
    ],
  };
  assert.equal(validAttachmentDocument(pollutedPayload), true);

  const editorB = createEditorHarness({ doc: '' });
  const pollutedEvent = createClipboardEvent({
    'text/plain': '合法正文\n\n',
    [clipboardAttachmentType]: JSON.stringify(pollutedPayload),
  });
  assert.equal(pasteEditorObjects(editorB, pollutedEvent), true);
  assert.equal(editorB.state.doc.toString(), text);
  assert.equal(listReadingPoints(editorB.state).length, 0);

  const [restored] = editorB.state.field(attachmentField);
  assert.deepEqual(Object.keys(restored).sort(), ['at', 'embed']);
  assert.deepEqual(Object.keys(restored.embed).sort(), ['assetId', 'boxes', 'display', 'mask', 'name']);
  assert.deepEqual(Object.keys(restored.embed.boxes[0]).sort(), ['height', 'id', 'width', 'x', 'y']);
  assert.equal('readingPoint' in restored, false);
  assert.equal('readingPoint' in restored.embed, false);
  assert.equal('readingPoint' in restored.embed.boxes[0], false);

  // 2) copyEditorObjects 导出侧白名单投影：即使源卡对象被附加污染键，导出 JSON 也零透传
  const taintedSourceObject = {
    at,
    readingPoint: { name: '源卡污染键' },
    embed: {
      assetId: VALID_ASSET_ID,
      display: '',
      boxes: [],
      mask: null,
      readingPoint: 'embed-source-leak',
    },
  };
  const editorA = createEditorHarness({ doc: text, objects: [taintedSourceObject] });
  editorA.dispatch({ selection: { anchor: 0, head: editorA.state.doc.length } });
  const copyEvent = createClipboardEvent();
  assert.equal(copyEditorObjects(editorA, copyEvent, false), true);
  const exported = JSON.parse(copyEvent.clipboardData.getData(clipboardAttachmentType));
  assert.deepEqual(Object.keys(exported).sort(), ['objects', 'text']);
  assert.deepEqual(Object.keys(exported.objects[0]).sort(), ['at', 'embed']);
  assert.deepEqual(Object.keys(exported.objects[0].embed).sort(), ['assetId', 'boxes', 'display', 'mask']);

  // 3) objects[] 中混入无合法 embed 的伪阅读点条目 -> 被 validAttachmentDocument 拒绝
  const editorC = createEditorHarness({ doc: '保持不变' });
  const invalidEvent = createClipboardEvent({
    'text/plain': '仅纯文本',
    [clipboardAttachmentType]: JSON.stringify({
      text: `伪正文${attachmentCharacter}`,
      objects: [{ at: 3, readingPoint: { id: 'rp-fake', name: '伪条目' } }],
    }),
  });
  assert.equal(pasteEditorObjects(editorC, invalidEvent), false);
  assert.equal(editorC.state.doc.toString(), '保持不变');
  assert.equal(editorC.state.field(attachmentField).length, 0);
  assert.equal(listReadingPoints(editorC.state).length, 0);
});
