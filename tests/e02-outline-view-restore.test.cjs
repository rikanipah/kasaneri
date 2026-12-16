const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const {
  COMMANDS,
  DEFAULT_SHORTCUTS,
  normalizeShortcuts,
  canonicalShortcut,
  EditorState,
  history,
  attachmentField,
  addReadingPoint,
  listReadingPoints,
  visibleReadingPoints,
  isReadingPointVisible,
  flashingReadingPointId,
  setReadingPointVisibility,
  readingPointExtension,
  buildReadingPointDecorations,
  HIGHLIGHT_KEYS,
  SYSTEM_HIGHLIGHT_KEYS,
  createDefaultHighlightVisibility,
  normalizeHighlightVisibility,
  systemZoneHighlights,
  effectiveHighlightVisibility,
  zoneHighlightKeys,
  isHighlightControlVisible,
  toggleHighlightVisibility,
  isHighlightToggleActive,
  readingPointsSettingKey,
  normalizeStoredReadingPoints,
  serializeReadingPoints,
  readingPointsForSection,
  DEFAULT_READING_POINT_FLASH_MS,
  OUTLINE_MODES,
  OutlineReadingPointController,
  normalizeOutlineMode,
  outlineReadingPointItems,
  cardViewStateKey,
  normalizeCardViewState,
  resolveOpenViewPosition,
  createCardViewStateStore,
  Repository,
} = require('../dist/storage-test.cjs');

const command = id => {
  const found = COMMANDS.find(item => item.id === id);
  assert.ok(found, '命令表里没有 ' + id);
  return found;
};

function createEditorHarness({ doc = '', points = [], visible = true } = {}) {
  let state = EditorState.create({
    doc,
    extensions: [
      history(),
      readingPointExtension({ points, visible, flashingId: null }),
      attachmentField.init(() => []),
    ],
  });
  return {
    get state() {
      return state;
    },
    dispatch(transactionOrSpec) {
      const tr =
        transactionOrSpec && transactionOrSpec.startState ? transactionOrSpec : state.update(transactionOrSpec);
      state = tr.state;
      return tr;
    },
  };
}

function createFakeScheduler() {
  const timers = [];
  return {
    timers,
    scheduler: {
      set(callback, ms) {
        timers.push({ callback, ms, cleared: false });
        return timers.length;
      },
      clear(handle) {
        const timer = timers[handle - 1];
        if (timer) timer.cleared = true;
      },
    },
  };
}

function paragraphs(count) {
  return Array.from({ length: count }, (_, index) => `第${index + 1}段：这是用于视图恢复与阅读点跳转的合成正文内容。`);
}

function lineRangeOf(content, paragraphNumber) {
  const lines = content.split('\n');
  let start = 0;
  for (let i = 0; i < paragraphNumber - 1; i++) start += lines[i].length + 1;
  return { start, end: start + lines[paragraphNumber - 1].length };
}

test('E02-UI.1：阅读点快捷键默认留空、作用域正确且支持自定义绑定与清空校验', () => {
  const add = command('addReadingPoint');
  const toggle = command('toggleHighlightReadingPoint');
  assert.equal(add.scope, 'editor');
  assert.equal(toggle.scope, 'global');
  assert.equal(add.key, '');
  assert.equal(toggle.key, '');
  assert.equal(DEFAULT_SHORTCUTS.addReadingPoint, '');
  assert.equal(DEFAULT_SHORTCUTS.toggleHighlightReadingPoint, '');
  assert.equal(DEFAULT_SHORTCUTS.toggleHighlightAll, 'Ctrl+\\', '既有默认键不受影响');

  const defaults = normalizeShortcuts(null);
  assert.equal(defaults.addReadingPoint, '');
  assert.equal(defaults.toggleHighlightReadingPoint, '');

  const bound = normalizeShortcuts({ addReadingPoint: 'Alt+Shift+R', toggleHighlightReadingPoint: 'ctrl+alt+r' });
  assert.equal(bound.addReadingPoint, 'Alt+Shift+R');
  assert.equal(bound.toggleHighlightReadingPoint, 'Ctrl+Alt+R');
  assert.equal(canonicalShortcut(' alt + shift + r '), 'Alt+Shift+R');

  assert.equal(normalizeShortcuts({ addReadingPoint: '' }).addReadingPoint, '', '用户可清空绑定');
  assert.throws(() => normalizeShortcuts({ addReadingPoint: 'R' }), /组合键|功能键/);
  assert.equal(normalizeShortcuts({ toggleHighlightReadingPoint: 'F5' }).toggleHighlightReadingPoint, 'F5');
  assert.throws(() => normalizeShortcuts({ addReadingPoint: 'Alt+D' }), /快捷键重复/);
  assert.throws(() => normalizeShortcuts({ addReadingPoint: 'Escape' }), /组合键|功能键/);
  assert.throws(() => normalizeShortcuts({ addReadingPoint: 'Hyper+R' }), /快捷键格式无效/);
  assert.throws(() => normalizeShortcuts({ toggleHighlightReadingPoint: 'Alt+Shift+R', addReadingPoint: 'Alt+Shift+R' }), /快捷键重复/);
});

test('E02-UI.2：三区高亮分工——体系区仅放行关联与阅读点，待办与复习区六类全显隐且兼容旧设置', () => {
  assert.deepEqual([...HIGHLIGHT_KEYS], ['extract', 'cloze', 'topic', 'related', 'prerequisite', 'readingPoint']);
  assert.deepEqual([...SYSTEM_HIGHLIGHT_KEYS], ['related', 'readingPoint']);
  assert.deepEqual(createDefaultHighlightVisibility(), {
    extract: true,
    cloze: true,
    topic: true,
    related: true,
    prerequisite: true,
    readingPoint: true,
  });

  // 兼容旧版 highlights:<id>：缺少 readingPoint 默认 true，缺少 prerequisite 回退 related
  const legacy = normalizeHighlightVisibility({ extract: false, cloze: true, topic: false, related: false });
  assert.deepEqual(legacy, {
    extract: false,
    cloze: true,
    topic: false,
    related: false,
    prerequisite: false,
    readingPoint: true,
  });
  assert.equal(normalizeHighlightVisibility(null).readingPoint, true);
  assert.equal(normalizeHighlightVisibility({ readingPoint: false }).readingPoint, false);

  const raw = { extract: true, cloze: true, topic: true, related: true, prerequisite: true, readingPoint: true };
  const system = effectiveHighlightVisibility(raw, true);
  assert.deepEqual(system, {
    extract: false,
    cloze: false,
    topic: false,
    related: true,
    prerequisite: false,
    readingPoint: true,
  });
  assert.deepEqual(systemZoneHighlights({ ...raw, related: false, readingPoint: false }), {
    extract: false,
    cloze: false,
    topic: false,
    related: false,
    prerequisite: false,
    readingPoint: false,
  });

  // 待办与复习区放行全部 6 类并支持逐项显隐
  assert.deepEqual([...zoneHighlightKeys(false)], [...HIGHLIGHT_KEYS]);
  for (const key of HIGHLIGHT_KEYS) {
    assert.equal(isHighlightControlVisible(false, key), true, '待办/复习区应显示 ' + key);
    const off = toggleHighlightVisibility(raw, false, key);
    assert.equal(off[key], false, key + ' 应被关闭');
    assert.equal(isHighlightToggleActive(off, false, key), false);
    assert.equal(isHighlightToggleActive(off, false, 'all'), false);
    const on = toggleHighlightVisibility(off, false, key);
    assert.equal(on[key], true);
  }
  const allOff = toggleHighlightVisibility(raw, false, 'all');
  assert.deepEqual(allOff, {
    extract: false,
    cloze: false,
    topic: false,
    related: false,
    prerequisite: false,
    readingPoint: false,
  });
  assert.deepEqual(toggleHighlightVisibility(allOff, false, 'all'), raw);

  // 体系区只显示关联/阅读点/全部控制，其余四类隐藏且切换无效
  for (const key of HIGHLIGHT_KEYS) {
    assert.equal(isHighlightControlVisible(true, key), key === 'related' || key === 'readingPoint', key);
  }
  assert.equal(isHighlightControlVisible(true, 'extract'), false);
  assert.equal(isHighlightControlVisible(true, 'prerequisite'), false);
  const relatedOff = toggleHighlightVisibility(raw, true, 'related');
  assert.equal(relatedOff.related, false);
  assert.equal(relatedOff.readingPoint, true);
  assert.equal(relatedOff.extract, true, '体系区切换不破坏本卡保存的其它区域偏好');
  const pointOff = toggleHighlightVisibility(raw, true, 'readingPoint');
  assert.equal(pointOff.related, true);
  assert.equal(pointOff.readingPoint, false);
  const systemAllOff = toggleHighlightVisibility(raw, true, 'all');
  assert.equal(systemAllOff.related, false);
  assert.equal(systemAllOff.readingPoint, false);
  assert.equal(systemAllOff.extract, true);
  assert.equal(isHighlightToggleActive(systemAllOff, true, 'all'), false);
  assert.equal(toggleHighlightVisibility(raw, true, 'extract').extract, true, '体系区忽略未放行键');
  const resolved = effectiveHighlightVisibility({ ...raw, related: false }, true);
  assert.equal(resolved.related, false);
  assert.equal(resolved.readingPoint, true);
});

test('E02-UI.3：大纲栏阅读点视图——隐藏高亮仍可点击跳转、临时突出显示定时清除且保留隐藏开关，重命名删除闭合', () => {
  const content = paragraphs(24).join('\n');
  const editor = createEditorHarness({ doc: content, visible: false });
  const p12 = lineRangeOf(content, 12);
  const p20 = lineRangeOf(content, 20);
  const point = addReadingPoint(editor, { id: 'rp-p12', name: '第12段重点', from: p12.start, to: p12.end });
  addReadingPoint(editor, { id: 'rp-p20', name: '第20段重点', from: p20.start, to: p20.end });
  assert.equal(point.name, '第12段重点');
  assert.equal(listReadingPoints(editor.state).length, 2);

  // 隐藏正文阅读点高亮
  setReadingPointVisibility(editor, false);
  assert.equal(isReadingPointVisible(editor.state), false);
  assert.equal(visibleReadingPoints(editor.state).length, 0);
  assert.equal(buildReadingPointDecorations(editor.state).size, 0);

  const { scheduler, timers } = createFakeScheduler();
  const controller = new OutlineReadingPointController(scheduler, DEFAULT_READING_POINT_FLASH_MS);
  const target = { get state() { return editor.state; }, dispatch: tr => editor.dispatch(tr) };

  // 隐藏态下列表仍完整可读
  const items = controller.items([target]);
  assert.equal(items.length, 2);
  assert.deepEqual(items.map(item => item.name), ['第12段重点', '第20段重点']);
  assert.deepEqual(items.map(item => item.order), [0, 1]);
  assert.equal(items[0].flashing, false);

  // 点击列表项：跳转到第 12 段并触发临时突出显示（仅放行该条目）
  const located = controller.locate([target], 'rp-p12');
  assert.ok(located);
  assert.equal(editor.state.selection.main.anchor, p12.start);
  assert.equal(editor.state.selection.main.head, p12.end);
  assert.equal(flashingReadingPointId(editor.state), 'rp-p12');
  assert.equal(isReadingPointVisible(editor.state), false, '临时突出显示不得改写用户隐藏设置');
  assert.deepEqual(visibleReadingPoints(editor.state).map(item => item.id), ['rp-p12']);
  assert.equal(buildReadingPointDecorations(editor.state).size, 1);
  assert.equal(controller.items([target])[0].flashing, true);
  assert.equal(controller.items([target])[1].flashing, false);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, DEFAULT_READING_POINT_FLASH_MS);

  // 定时结束：清除临时突出显示并恢复隐藏态，底层锚点零丢失
  timers[0].callback();
  assert.equal(flashingReadingPointId(editor.state), null);
  assert.equal(visibleReadingPoints(editor.state).length, 0);
  assert.equal(buildReadingPointDecorations(editor.state).size, 0);
  assert.equal(isReadingPointVisible(editor.state), false);
  assert.equal(listReadingPoints(editor.state).length, 2);

  // 再次点击后重命名，列表闭合得到新名称
  controller.locate([target], 'rp-p20');
  timers[timers.length - 1].callback();
  assert.equal(controller.rename([target], 'rp-p12', '  新名称  '), true);
  assert.equal(listReadingPoints(editor.state).find(item => item.id === 'rp-p12').name, '新名称');
  assert.equal(controller.items([target])[0].name, '新名称');
  assert.equal(controller.rename([target], 'rp-p12', '   '), false, '空白名称拒绝');
  assert.equal(controller.rename([target], '不存在', 'x'), false);

  // 删除闭合：条目移除，另一条不受影响
  assert.equal(controller.remove([target], 'rp-p12'), true);
  assert.deepEqual(listReadingPoints(editor.state).map(item => item.id), ['rp-p20']);
  assert.deepEqual(controller.items([target]).map(item => item.id), ['rp-p20']);
  assert.equal(controller.remove([target], 'rp-p12'), false);
  assert.equal(outlineReadingPointItems([editor.state]).length, 1);

  // 模式切换契约
  assert.deepEqual([...OUTLINE_MODES], ['headings', 'reading-points']);
  assert.equal(normalizeOutlineMode('reading-points'), 'reading-points');
  assert.equal(normalizeOutlineMode('headings'), 'headings');
  assert.equal(normalizeOutlineMode('unknown'), 'headings');
  controller.dispose();
});

test('E02-UI.4：阅读点本机承载编解码——结构校验、分区恢复与旧 highlights 默认 readingPoint=true', () => {
  assert.equal(readingPointsSettingKey('card-1'), 'cardReadingPoints:card-1');
  const normalized = normalizeStoredReadingPoints([
    { id: 'rp-1', name: ' 第一点 ', ranges: [{ start: 10, end: 20 }] },
    { id: 'rp-2', name: '答案点', section: 'answer', ranges: [{ start: 0, end: 3 }] },
    { id: 'rp-1', name: '重复编号', ranges: [{ start: 1, end: 2 }] },
    { id: '', name: '空编号', ranges: [{ start: 1, end: 2 }] },
    { id: 'rp-3', name: '', ranges: [{ start: 1, end: 2 }] },
    { id: 'rp-4', name: '非法区间', ranges: [{ start: 5, end: 5 }, { start: -1, end: 3 }, { start: 1.5, end: 4 }] },
    { id: 'rp-5', name: '缺区间' },
    null,
    'bad',
  ]);
  assert.deepEqual(normalized, [
    { id: 'rp-1', name: '第一点', ranges: [{ start: 10, end: 20 }], section: 'question' },
    { id: 'rp-2', name: '答案点', ranges: [{ start: 0, end: 3 }], section: 'answer' },
  ]);
  assert.deepEqual(normalizeStoredReadingPoints({ points: normalized }), normalized, '兼容 {points:[]} 外壳');
  assert.deepEqual(normalizeStoredReadingPoints(null), []);

  const serialized = serializeReadingPoints(normalized);
  assert.deepEqual(serialized, normalized);
  assert.deepEqual(readingPointsForSection(normalized, 'question'), [
    { id: 'rp-1', name: '第一点', ranges: [{ start: 10, end: 20 }] },
  ]);
  assert.deepEqual(readingPointsForSection(normalized, 'answer'), [
    { id: 'rp-2', name: '答案点', ranges: [{ start: 0, end: 3 }] },
  ]);

  const repo = new Repository(mkdtempSync(join(tmpdir(), 'e02-ui-store-')));
  try {
    const folder = repo.create({ kind: 'folder', title: '合成文件夹', parentId: null, content: '', answer: '' }).node;
    const card = repo.create({ kind: 'material', title: '合成卡片', parentId: folder.id, content: '甲\n乙', answer: '' }).node;
    const before = repo.query('SELECT * FROM nodes WHERE id=?').get(card.id);
    repo.setSetting(readingPointsSettingKey(card.id), serialized);
    assert.deepEqual(normalizeStoredReadingPoints(repo.getSetting(readingPointsSettingKey(card.id))), serialized);
    assert.deepEqual(repo.query('SELECT * FROM nodes WHERE id=?').get(card.id), before, '本机承载写入不触碰节点行');
    // 旧版卡片只存 5 类高亮时阅读点默认显示
    repo.setSetting('highlights:' + card.id, { extract: false, cloze: true, topic: true, related: true });
    assert.equal(normalizeHighlightVisibility(repo.getSetting('highlights:' + card.id)).readingPoint, true);
  } finally {
    repo.close();
  }
});

test('E02-UI.5：默认视图恢复——第 12 段阅读点、停在第 20 段切走重开默认回第 20 段，主动点阅读点才回第 12 段，修订与排程零改动', async () => {
  const repo = new Repository(mkdtempSync(join(tmpdir(), 'e02-ui-restore-')));
  try {
    const content = paragraphs(24).join('\n');
    const p12 = lineRangeOf(content, 12);
    const p20 = lineRangeOf(content, 20);
    const folder = repo.create({ kind: 'folder', title: '合成文件夹', parentId: null, content: '', answer: '' }).node;
    const card = repo.create({ kind: 'material', title: '卡片 B', parentId: folder.id, content, answer: '' }).node;

    // 为卡片 B 布置待办与复习排程夹具，任何视图/阅读点持久化都不得改动它们
    repo.query(
      'INSERT INTO reading_state(node_id,due_at,interval_ms,reps,last_read_at,enabled,revision,reading_position,postponed_at,buried_until,folder_id,eligible) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
    ).run(card.id, 1700000000000, 86400000, 3, 1699000000000, 1, 7, 0, 0, 0, folder.id, 1);
    repo.query(
      'INSERT INTO review_cards(node_id,algorithm,algorithm_version,state,due_at,enabled,revision,updated_at,reps,lapses,scheduled_days,folder_id,node_alive_cloze,eligible) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    ).run(card.id, 'fsrs', '6', 'review', 1700000000000, 1, 5, 1699000000000, 4, 1, 12, folder.id, 0, 1);

    const nodeBefore = repo.query('SELECT * FROM nodes WHERE id=?').get(card.id);
    const readingBefore = repo.query('SELECT * FROM reading_state WHERE node_id=?').get(card.id);
    const reviewBefore = repo.query('SELECT * FROM review_cards WHERE node_id=?').get(card.id);
    const syncBefore = repo.query('SELECT count(*) AS count FROM sync_content_versions').get().count;
    assert.equal(nodeBefore.revision, 0);

    // 在卡片 B 第 12 段设阅读点（通过 settings 本机承载，不触发 save）
    repo.setSetting(
      readingPointsSettingKey(card.id),
      serializeReadingPoints([{ id: 'rp-p12', name: '第12段重点', ranges: [{ start: p12.start, end: p12.end }], section: 'question' }]),
    );

    const port = {
      read: async key => repo.getSetting(key),
      write: async (key, value) => repo.setSetting(key, value),
    };
    const tracker = createCardViewStateStore(port);
    assert.equal(await tracker.load(card.id), null);
    assert.equal(await tracker.resolve(card.id), 0, '从未打开过且无历史位置时不滚动');

    // 滚动停在第 20 段后切走：记录本机视图位置
    assert.equal(await tracker.record(card.id, p20.start), true);
    assert.equal(cardViewStateKey(card.id), 'cardViewState:' + card.id);
    assert.deepEqual(repo.getSetting(cardViewStateKey(card.id)), { position: p20.start });
    assert.equal(await tracker.record(card.id, p20.start), false, '同一位置重复切走不重复写');
    assert.equal(await tracker.record(card.id, 0), false, '0 位置不写');
    assert.deepEqual(await tracker.load(card.id), { position: p20.start });

    // 重新打开：默认恢复到第 20 段
    assert.equal(await tracker.resolve(card.id), p20.start);
    assert.equal(
      resolveOpenViewPosition({ stored: normalizeCardViewState(repo.getSetting(cardViewStateKey(card.id))), legacyReadingPosition: 0 }),
      p20.start,
    );

    // 若本次打开带有显式锚点跳转目标，则优先跳至目标锚点
    assert.equal(resolveOpenViewPosition({ stored: p20.start, explicitAnchorFrom: p12.start }), p12.start);
    assert.equal(await tracker.resolve(card.id, { explicitAnchorFrom: p12.start }), p12.start);
    assert.equal(resolveOpenViewPosition({ stored: p20.start, explicitAnchorFrom: 0 }), 0);
    // 兼容旧待办 readingPosition 兜底，但已记录的视图位置优先
    assert.equal(resolveOpenViewPosition({ stored: null, legacyReadingPosition: p12.start }), p12.start);
    assert.equal(resolveOpenViewPosition({ stored: p20.start, legacyReadingPosition: p12.start }), p20.start);
    assert.equal(resolveOpenViewPosition({ stored: -5, legacyReadingPosition: -1 }), 0);
    assert.equal(normalizeCardViewState('bad'), null);
    assert.deepEqual(normalizeCardViewState(321.9), { position: 321 });

    // 模拟重新打开卡片：从本机承载恢复阅读点，默认仍停在第 20 段
    const storedPoints = normalizeStoredReadingPoints(repo.getSetting(readingPointsSettingKey(card.id)));
    assert.equal(storedPoints.length, 1);
    const reopened = createEditorHarness({
      doc: content,
      points: readingPointsForSection(storedPoints, 'question'),
      visible: true,
    });
    const reopenPosition = await tracker.resolve(card.id);
    assert.equal(reopenPosition, p20.start, '重开默认恢复上次关闭前的第 20 段');
    assert.notEqual(reopenPosition, p12.start);
    assert.equal(reopened.state.selection.main.head, 0, '默认打开不主动跳到阅读点');

    // 只有用户主动点击大纲栏阅读点时才跳回第 12 段
    const { scheduler, timers } = createFakeScheduler();
    const controller = new OutlineReadingPointController(scheduler, DEFAULT_READING_POINT_FLASH_MS);
    const target = { get state() { return reopened.state; }, dispatch: tr => reopened.dispatch(tr) };
    assert.equal(controller.items([target]).length, 1);
    controller.locate([target], 'rp-p12');
    assert.equal(reopened.state.selection.main.anchor, p12.start);
    assert.equal(reopened.state.selection.main.head, p12.end);
    assert.equal(flashingReadingPointId(reopened.state), 'rp-p12');
    timers[0].callback();
    assert.equal(flashingReadingPointId(reopened.state), null);
    controller.dispose();

    // 新增阅读点不覆盖其他阅读点，也不改变默认恢复上次关闭位置的规则
    const second = addReadingPoint(reopened, { id: 'rp-p20', name: '第20段标注', from: p20.start, to: p20.end });
    assert.equal(second.name, '第20段标注');
    assert.deepEqual(listReadingPoints(reopened.state).map(item => item.id), ['rp-p12', 'rp-p20']);
    repo.setSetting(
      readingPointsSettingKey(card.id),
      serializeReadingPoints([...storedPoints, { ...second, section: 'question' }]),
    );
    assert.equal(normalizeStoredReadingPoints(repo.getSetting(readingPointsSettingKey(card.id))).length, 2);
    assert.equal(await tracker.resolve(card.id), p20.start, '新增阅读点后默认仍恢复上次关闭位置');

    // 全程不触碰节点修订、内容版本、待办与复习排程
    assert.deepEqual(repo.query('SELECT * FROM nodes WHERE id=?').get(card.id), nodeBefore);
    assert.equal(repo.query('SELECT * FROM nodes WHERE id=?').get(card.id).revision, 0);
    assert.deepEqual(repo.query('SELECT * FROM reading_state WHERE node_id=?').get(card.id), readingBefore);
    assert.deepEqual(repo.query('SELECT * FROM review_cards WHERE node_id=?').get(card.id), reviewBefore);
    assert.equal(repo.query('SELECT count(*) AS count FROM sync_content_versions').get().count, syncBefore);
    assert.equal(repo.query('SELECT count(*) AS count FROM sync_op_stream').get().count, 0, '本机键写入不产生同步操作');
  } finally {
    repo.close();
  }
});
