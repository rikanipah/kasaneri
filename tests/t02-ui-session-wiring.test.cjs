const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Worker } = require('node:worker_threads');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');

const REPO = process.env.T02_REPO_DIR || resolve(__dirname, '..');
const {
  DatabaseClient,
  Repository,
  createCardCreators,
  newNode,
  recordCreation,
  readingPointsSettingKey,
  cardViewStateKey,
  normalizeStoredReadingPoints,
  normalizeCardViewState,
  resolveOpenViewPosition,
  serializeReadingPoints,
} = require(join(REPO, 'dist', 'storage-test.cjs'));

const DAY = 86400000;
function studyDayAt(ts, dayStartHour, offsetDays) {
  const d = new Date(ts);
  if (d.getHours() < dayStartHour) d.setDate(d.getDate() - 1);
  d.setHours(dayStartHour, 0, 0, 0);
  d.setDate(d.getDate() + offsetDays);
  return d.getTime();
}

async function startClient(root, name) {
  const worker = new Worker(join(REPO, 'dist', 'worker.cjs'), {
    workerData: { libraryDir: join(root, name), trashDir: join(root, name + '-trash'), locale: 'zh-CN' },
  });
  const connection = new DatabaseClient(worker, () => {});
  await connection.ready;
  return connection;
}

function readState(libDir, nodeId) {
  const db = new Repository(libDir);
  try {
    const row = db.query('SELECT due_at,interval_ms,reps,last_read_at,enabled,revision FROM reading_state WHERE node_id=?').get(nodeId);
    const logs = Number(db.query('SELECT COUNT(*) AS n FROM reading_log WHERE node_id=? AND undone_at IS NULL').get(nodeId).n);
    const pending = db.getSetting('readingPendingGrade:' + nodeId) ?? null;
    const undoSettings = Number(db.query("SELECT COUNT(*) AS n FROM settings WHERE key LIKE 'creationUndoReading:%'").get().n);
    const schema = db.info().schemaVersion;
    return { row, logs, pending, undoSettings, schema };
  } finally {
    db.close();
  }
}

function makeDraft(note) {
  return {
    note,
    content: note.content ?? '',
    answer: note.answer ?? '',
    savedContent: note.content ?? '',
    savedAnswer: note.answer ?? '',
  };
}

/** 用真实 UI 模块函数 + 真实 Worker 联测的渲染层依赖装配。 */
function createUi(client, sessionStudy) {
  const state = {
    calls: [],
    opened: [],
    messages: [],
    undoStack: [],
    counts: 0,
    anchors: 0,
    relations: 0,
    applyCalls: 0,
    presentCalls: 0,
    currentCardId: null,
    draft: null,
  };
  let queue = Promise.resolve();
  const sessionView = {
    study: sessionStudy ?? null,
    applyPresentation() {
      state.applyCalls += 1;
    },
    async present() {
      state.presentCalls += 1;
    },
  };
  const request = async (action, payload) => {
    state.calls.push({ action, payload });
    return client.request(action, payload);
  };
  const enqueue = action => {
    queue = queue.then(action).catch(error => {
      state.messages.push(error instanceof Error ? error.message : String(error));
    });
    return queue;
  };
  const drain = async () => {
    await queue;
    await new Promise(resolveTick => setImmediate(resolveTick));
    await queue;
  };
  const open = async id => {
    state.opened.push(id);
    state.currentCardId = id;
  };
  const save = async () => {};
  const countsRefresh = async () => {
    state.counts += 1;
  };
  const forgetDraft = id => {
    if (state.draft?.note.id === id) state.draft = null;
  };
  const nodeDeps = {
    services: {
      ask: async () => '',
      request,
      enqueue,
      save,
      open,
      breadcrumbs: async () => {},
      emptyWorkspace: () => {},
      recordUndo: entry => state.undoStack.push(entry),
    },
    views: {
      tree: { refresh: async () => {}, reveal: async () => {}, update: () => {} },
      browser: { visible: false, close: async () => {}, refresh: () => {}, showCreated: async () => {} },
      session: sessionView,
    },
    editor: {
      currentCardId: () => state.currentCardId,
      currentNote: () => state.draft?.note ?? null,
      focusEditor: () => {},
      getDraft: id => (state.draft?.note.id === id ? state.draft : undefined),
      forgetDraft,
    },
    state: { activeFolderId: () => null, setActiveFolder: () => {} },
    refresh: {
      anchors: async () => {
        state.anchors += 1;
      },
      relations: async () => {
        state.relations += 1;
      },
      counts: countsRefresh,
    },
  };
  const creators = createCardCreators({
    services: {
      request,
      directoryMove: request,
      trashRequest: request,
      enqueue,
      save,
      open,
      message: text => state.messages.push(text),
    },
    editor: {
      currentDraft: () => state.draft,
      focusQuestionEditor: () => {},
      forgetDraft,
    },
    tree: { selectedTreeNode: () => null, refreshTree: async () => {}, revealTree: async () => {} },
    history: {
      recordCreation: node => recordCreation(nodeDeps, node),
      recordUndo: entry => state.undoStack.push(entry),
    },
    refresh: {
      renderBreadcrumbs: async () => {},
      refreshAnchors: async () => {
        state.anchors += 1;
      },
      refreshRelations: async () => {
        state.relations += 1;
      },
      refreshCounts: countsRefresh,
    },
    session: sessionView,
  });
  const setDraft = note => {
    state.draft = makeDraft(note);
    state.currentCardId = note.id;
  };
  const callsOf = action => state.calls.filter(call => call.action === action);
  return { state, sessionView, nodeDeps, creators, setDraft, callsOf, drain };
}

async function setupDeck(client, title, content) {
  const req = (action, payload) => client.request(action, payload);
  const folder = (await req('create', { kind: 'folder', parentId: null, title })).node;
  const card = (
    await req('create', { kind: 'topic', parentId: folder.id, title: title + '-B', content })
  ).node;
  return { folder, card, req };
}

test('T02-UI-1: 活动待办会话内 Alt+A/S/D 摘录建子卡 C 携带凭据、留在 B、刷新快照；同周期 D 不推迟', { timeout: 20000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 't02-ui1-'));
  const libDir = join(root, 'library');
  const client = await startClient(root, 'library');
  try {
    const { folder, card: cardB, req } = await setupDeck(client, 'UI-Deck1', 'Alpha Beta Gamma Delta Echo Foxtrot');
    const snap = await req('reviewStart', { folderId: folder.id, mode: 'reading' });
    assert.equal(snap.item?.id, cardB.id);
    assert.equal(snap.mode, 'reading');
    const ui = createUi(client, snap);
    const openedB = await req('openCard', { id: cardB.id });
    ui.setDraft(openedB.note);
    const cred = { sessionId: snap.sessionId, token: snap.item.token };

    const beforeNow = Date.now();
    ui.creators.createExcerpt(ui.state.draft, 'question', 'extract', 0, 5);
    await ui.drain();

    const creates = ui.callsOf('create');
    assert.equal(creates.length, 1);
    assert.deepEqual(creates[0].payload.readingSession, cred, 'create 必须自动附带在手卡凭据');
    assert.equal(creates[0].payload.parentId, cardB.id);
    assert.equal(creates[0].payload.sourceId, cardB.id);

    assert.equal(ui.state.opened.length, 0, '带凭据制卡后不得跳转到新卡 C');
    assert.equal(ui.state.currentCardId, cardB.id, '编辑器留在原卡 B');
    assert.equal(ui.state.presentCalls, 0, '不得重新 present 导致跳卡/重置位置');
    assert.ok(ui.state.applyCalls >= 1, '应接纳快照刷新状态栏');
    assert.ok(ui.state.counts >= 1, '应刷新计数');
    assert.ok(ui.state.anchors >= 1);
    assert.equal(ui.sessionView.study.item?.id, cardB.id);
    assert.equal(ui.sessionView.study.item?.token, cred.token, '令牌保持不变');
    assert.equal(ui.sessionView.study.sessionId, cred.sessionId);

    const children = (await req('children', { parentId: cardB.id })).items;
    assert.equal(children.length, 1);
    const cardC = children[0];
    assert.equal(cardC.kind, 'material');

    const afterNow = Date.now();
    const flagsC = (await req('openCard', { id: cardB.id })).flags;
    assert.equal(flagsC.pushEnabled, true);
    assert.ok(
      flagsC.dueAt >= studyDayAt(beforeNow, 4, 1) && flagsC.dueAt <= studyDayAt(afterNow, 4, 1),
      'B 应进入处理后待评价（下一学习日）',
    );
    const refreshed = await req('reviewRefresh', { mode: 'reading' });
    assert.equal(refreshed.item?.id, cardB.id, '刷新后仍留在 B');
    assert.equal(refreshed.item?.token, cred.token);

    // 同周期再制卡 D（检测卡摘录）不得推迟 B 的 due_at 或更换令牌
    ui.creators.createExcerpt(ui.state.draft, 'question', 'cloze', 6, 12);
    await ui.drain();
    const createsD = ui.callsOf('create');
    assert.equal(createsD.length, 2);
    assert.deepEqual(createsD[1].payload.readingSession, cred);
    assert.equal(createsD[1].payload.kind, 'cloze');
    assert.equal(ui.state.opened.length, 0, '第二次制卡仍留在 B');
    assert.equal(ui.sessionView.study.item?.id, cardB.id);
    assert.equal(ui.sessionView.study.item?.token, cred.token);
    assert.equal(ui.sessionView.study.item?.revision, refreshed.item.revision, '同周期追加不刷新 revision');
    const flagsD = (await req('openCard', { id: cardB.id })).flags;
    assert.equal(flagsD.dueAt, flagsC.dueAt, '同周期追加制卡 D 不推迟 B 的到期日');
    const childrenAfterD = (await req('children', { parentId: cardB.id })).items;
    assert.equal(childrenAfterD.length, 2);

    await client.close();
    const st = readState(libDir, cardB.id);
    assert.equal(st.schema, 47);
    assert.equal(st.row.enabled, 1);
    assert.equal(st.row.reps, 0, '不得伪造评价次数');
    assert.equal(st.row.interval_ms, DAY);
    assert.equal(st.logs, 0, '不得伪造阅读日志');
    assert.ok(st.pending, '处理后待评价标记应激活');
    assert.equal(st.pending.childId, cardC.id, '标记保留当前周期首张子卡');
  } finally {
    await client.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

test('T02-UI-2: 活动待办会话内 Alt+Q/W/E 包父卡携带凭据、留在 B、不跳父卡；撤销原子恢复 B 排程与会话', { timeout: 20000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 't02-ui2-'));
  const libDir = join(root, 'library');
  const client = await startClient(root, 'library');
  try {
    const { folder, card: cardB, req } = await setupDeck(client, 'UI-Deck2', 'Wrap Body Text Here');
    const snap = await req('reviewStart', { folderId: folder.id, mode: 'reading' });
    assert.equal(snap.item?.id, cardB.id);
    const cred = { sessionId: snap.sessionId, token: snap.item.token };
    const ui = createUi(client, snap);
    const openedB = await req('openCard', { id: cardB.id });
    ui.setDraft(openedB.note);
    const flagsBefore = openedB.flags;

    const beforeNow = Date.now();
    // fromShortcut / jumpToParent 传 true，模拟 Alt+Q/W/E 在会话内也不得跳走
    ui.creators.createParentAbove('topic', ui.state.draft, 'question', 0, 4, true);
    await ui.drain();

    const creates = ui.callsOf('create');
    assert.equal(creates.length, 1);
    assert.equal(creates[0].payload.wrapId, cardB.id, '包父卡应通过 wrapId 标明来源卡 B');
    assert.equal(creates[0].payload.parentId, folder.id);
    assert.deepEqual(creates[0].payload.readingSession, cred);
    assert.equal(ui.state.opened.length, 0, '会话内包父卡不得跳到新父卡');
    assert.equal(ui.state.currentCardId, cardB.id, '编辑器留在原卡 B');
    assert.equal(ui.state.presentCalls, 0);
    assert.ok(ui.state.applyCalls >= 1);
    assert.equal(ui.sessionView.study.item?.id, cardB.id);
    assert.equal(ui.sessionView.study.item?.token, cred.token);

    const folderChildren = (await req('children', { parentId: folder.id })).items;
    assert.equal(folderChildren.length, 1, 'B 已包入新父卡，文件夹下只剩新父卡');
    const parentCard = folderChildren.find(node => node.id !== cardB.id);
    assert.ok(parentCard);
    assert.equal(parentCard.kind, 'topic');
    assert.equal(parentCard.title, 'Wrap');
    const movedB = await req('get', { id: cardB.id });
    assert.equal(movedB.parentId, parentCard.id, 'B 应被包入新父卡');

    const afterNow = Date.now();
    const flagsAfterCreate = (await req('openCard', { id: cardB.id })).flags;
    assert.ok(
      flagsAfterCreate.dueAt >= studyDayAt(beforeNow, 4, 1) && flagsAfterCreate.dueAt <= studyDayAt(afterNow, 4, 1),
      'B 进入处理后待评价',
    );

    // 前端撤销这次包父卡（undoCreation）
    assert.equal(ui.state.undoStack.length, 1);
    const applyCountBeforeUndo = ui.state.applyCalls;
    const countsBeforeUndo = ui.state.counts;
    const presentsBeforeUndo = ui.state.presentCalls;
    await ui.state.undoStack.pop().run(() => {});
    const actions = ui.state.calls.map(call => call.action);
    assert.ok(!actions.includes('restoreMove'), '撤销父卡不能单独提交移位');
    assert.ok(actions.includes('undoCreation'), '撤销应删除新父卡');
    assert.equal(await req('openCard', { id: parentCard.id }), null, '新父卡应被移除');
    assert.equal((await req('get', { id: cardB.id })).parentId, folder.id, 'B 回到原文件夹');
    const flagsAfterUndo = (await req('openCard', { id: cardB.id })).flags;
    assert.equal(flagsAfterUndo.dueAt, flagsBefore.dueAt, 'B 原排程原子恢复');
    assert.equal(ui.state.currentCardId, cardB.id, '撤销后仍留在 B');
    assert.equal(ui.state.opened.length, 0, '撤销不强制重新打开 B');
    assert.equal(ui.state.presentCalls, presentsBeforeUndo, '当前已在 B 时不 present 跳卡');
    assert.ok(ui.state.applyCalls > applyCountBeforeUndo, '撤销后接纳刷新快照');
    assert.ok(ui.state.counts > countsBeforeUndo, '撤销后刷新计数');
    assert.equal(ui.sessionView.study.item?.id, cardB.id);
    assert.equal(ui.sessionView.study.item?.token, cred.token, '撤销不更换在手卡令牌');

    await client.close();
    const st = readState(libDir, cardB.id);
    assert.equal(st.pending, null, '撤销后清除处理后待评价标记');
    assert.equal(st.undoSettings, 0, '撤销后清除首次制卡恢复快照');
    assert.equal(st.logs, 0);
    assert.equal(st.row.reps, 0);
    assert.equal(st.row.due_at, flagsBefore.dueAt, '数据库排程恢复为制卡前原始到期时间');
  } finally {
    await client.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

test('T02-UI-3: newNode 对在手卡建子卡/wrapId 附带凭据并留 B；非当前会话卡/文件夹建卡不附带凭据', { timeout: 20000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 't02-ui3-'));
  const client = await startClient(root, 'library');
  try {
    const { folder, card: cardB, req } = await setupDeck(client, 'UI-Deck3', 'Node Actions Body Text');
    const cardX = (await req('create', { kind: 'topic', parentId: folder.id, title: 'Other-X', content: 'Other card body' })).node;
    const snap = await req('reviewStart', { folderId: folder.id, mode: 'reading' });
    assert.equal(snap.item?.id, cardB.id);
    const cred = { sessionId: snap.sessionId, token: snap.item.token };
    const ui = createUi(client, snap);
    const openedB = await req('openCard', { id: cardB.id });
    ui.setDraft(openedB.note);

    // 1) 树上/快捷键对当前在手待办卡 B 新建子卡
    const beforeNow = Date.now();
    await newNode(ui.nodeDeps, 'material', cardB.id, undefined);
    let creates = ui.callsOf('create');
    assert.equal(creates.length, 1);
    assert.equal(creates[0].payload.parentId, cardB.id);
    assert.deepEqual(creates[0].payload.readingSession, cred);
    assert.equal(ui.state.opened.length, 0, '带凭据新建子卡后留在 B');
    assert.equal(ui.state.presentCalls, 0);
    assert.equal(ui.state.currentCardId, cardB.id);
    assert.equal(ui.sessionView.study.item?.id, cardB.id);
    assert.equal(ui.sessionView.study.item?.token, cred.token);
    assert.equal((await req('children', { parentId: cardB.id })).items.length, 1);
    const flagsB1 = (await req('openCard', { id: cardB.id })).flags;
    assert.ok(flagsB1.dueAt >= studyDayAt(beforeNow, 4, 1), 'B 进入处理后待评价');
    const adoptedAfterInHand = ui.sessionView.study;

    // 2) 对非当前会话卡 X 新建子卡：不附带 readingSession，仍建卡并排程 X
    const beforeX = Date.now();
    await newNode(ui.nodeDeps, 'material', cardX.id, undefined);
    creates = ui.callsOf('create');
    assert.equal(creates.length, 2);
    assert.equal(creates[1].payload.parentId, cardX.id);
    assert.equal('readingSession' in creates[1].payload, false, '非当前会话卡不得附带会话凭据');
    const childX = (await req('children', { parentId: cardX.id })).items;
    assert.equal(childX.length, 1);
    assert.equal(ui.state.opened.length, 1, '会话外/非在手卡建卡照常打开新卡');
    assert.equal(ui.state.opened[0], childX[0].id);
    assert.equal(ui.sessionView.study, adoptedAfterInHand, '非在手卡建卡不应覆盖工作区会话快照');
    const flagsX = (await req('openCard', { id: cardX.id })).flags;
    assert.ok(flagsX.dueAt >= studyDayAt(beforeX, 4, 1), '来源卡 X 排程照常触发');

    // 3) 普通文件夹下新建顶层卡：不附带 readingSession
    await newNode(ui.nodeDeps, 'topic', folder.id, undefined);
    creates = ui.callsOf('create');
    assert.equal(creates.length, 3);
    assert.equal(creates[2].payload.parentId, folder.id);
    assert.equal('readingSession' in creates[2].payload, false, '文件夹下普通建卡不得附带会话凭据');
    assert.equal((await req('children', { parentId: folder.id })).items.length, 3);
    assert.equal(ui.sessionView.study, adoptedAfterInHand, '普通建卡不应覆盖会话快照');

    // 4) 对当前在手卡 B 用 wrapId 新建父卡：附带凭据且留在原编辑器
    const openedBeforeWrap = ui.state.opened.length;
    await newNode(ui.nodeDeps, 'topic', folder.id, undefined, undefined, { wrapId: cardB.id });
    creates = ui.callsOf('create');
    assert.equal(creates.length, 4);
    assert.equal(creates[3].payload.wrapId, cardB.id);
    assert.deepEqual(creates[3].payload.readingSession, cred);
    assert.equal(ui.state.opened.length, openedBeforeWrap, '带凭据 wrap 创建不跳转');
    const wrappedB = await req('get', { id: cardB.id });
    assert.notEqual(wrappedB.parentId, folder.id, 'B 已包入新父卡');
    assert.equal(ui.sessionView.study.item?.id, cardB.id);
    assert.equal(ui.sessionView.study.item?.token, cred.token);
  } finally {
    await client.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

test('T02-UI-4: 过期令牌/已停止会话负向拦截：前端持旧凭据发 create 被 Worker 拒绝且零建卡', { timeout: 20000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 't02-ui4-'));
  const client = await startClient(root, 'library');
  try {
    const { folder, card: cardB, req } = await setupDeck(client, 'UI-Deck4', 'Stale Token Body Text');
    const snap = await req('reviewStart', { folderId: folder.id, mode: 'reading' });
    assert.equal(snap.item?.id, cardB.id);
    const cred = { sessionId: snap.sessionId, token: snap.item.token };
    const ui = createUi(client, snap);
    const openedB = await req('openCard', { id: cardB.id });
    ui.setDraft(openedB.note);

    // 后端正常提交 B，使前端手中的旧 token 过期
    await req('reviewGrade', {
      sessionId: snap.sessionId,
      token: snap.item.token,
      revision: snap.item.revision,
      action: 'read',
    });
    ui.creators.createExcerpt(ui.state.draft, 'question', 'extract', 0, 5);
    await ui.drain();
    let creates = ui.callsOf('create');
    assert.equal(creates.length, 1);
    assert.deepEqual(creates[0].payload.readingSession, cred, '前端仍按旧快照附带过期凭据');
    assert.equal(ui.state.messages.length, 1);
    assert.match(ui.state.messages[0], /已经提交|会话已改变|复习状态已改变/);
    assert.equal((await req('children', { parentId: cardB.id })).items.length, 0, '过期令牌不得建卡');
    assert.equal(ui.state.opened.length, 0);
    assert.equal(ui.sessionView.study, snap);

    // 停止会话后（sessionId 失效）再次尝试
    await req('reviewStop', { mode: 'reading' });
    ui.creators.createExcerpt(ui.state.draft, 'question', 'extract', 0, 5);
    await ui.drain();
    creates = ui.callsOf('create');
    assert.equal(creates.length, 2);
    assert.deepEqual(creates[1].payload.readingSession, cred);
    assert.equal(ui.state.messages.length, 2);
    assert.match(ui.state.messages[1], /会话已改变/);
    assert.equal((await req('children', { parentId: cardB.id })).items.length, 0, '已停止会话不得建卡');
    assert.equal((await req('children', { parentId: folder.id })).items.length, 1);
  } finally {
    await client.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

test('T02-UI-5: 会话外对已完成卡 B 制卡不附带凭据并再激活；活动会话对非当前卡同样不附带；撤销恢复已完成态并刷新会话计数', { timeout: 25000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 't02-ui5-'));
  const libDir = join(root, 'library');
  const client = await startClient(root, 'library');
  try {
    const { folder, card: cardB, req } = await setupDeck(client, 'UI-Deck5', 'Dismissed Reactivate Body');
    const cardA = (await req('create', { kind: 'topic', parentId: folder.id, title: 'Active-A', content: 'Active card body' })).node;

    // 将 B 置为已完成（dismissed）
    const s = await req('reviewStart', { folderId: folder.id, mode: 'reading' });
    const focused = await req('reviewFocus', { id: cardB.id, mode: 'reading' });
    assert.equal(focused.item?.id, cardB.id);
    await req('reviewGrade', {
      sessionId: focused.sessionId,
      token: focused.item.token,
      revision: focused.item.revision,
      action: 'dismiss',
    });
    await req('reviewStop', { mode: 'reading' });
    const dismissedB = await req('openCard', { id: cardB.id });
    assert.equal(dismissedB.flags.dismissed, true);
    assert.equal(dismissedB.flags.pushEnabled, false);

    // A) 会话外直接制卡：不附带 readingSession，B 自动再激活
    const ui = createUi(client, null);
    ui.setDraft(dismissedB.note);
    const beforeNow = Date.now();
    ui.creators.createExcerpt(ui.state.draft, 'question', 'extract', 0, 9);
    await ui.drain();
    let creates = ui.callsOf('create');
    assert.equal(creates.length, 1);
    assert.equal('readingSession' in creates[0].payload, false, '会话外直接制卡不得附带凭据');
    const childC = (await req('children', { parentId: cardB.id })).items[0];
    assert.ok(childC);
    assert.equal(ui.state.opened[0], childC.id, '会话外建卡照常打开新卡');
    const reactivated = await req('openCard', { id: cardB.id });
    assert.equal(reactivated.flags.dismissed, false, '已完成卡直接制卡应自动再激活');
    assert.equal(reactivated.flags.pushEnabled, true);
    assert.ok(reactivated.flags.dueAt >= studyDayAt(beforeNow, 4, 1));

    // 前端撤销：子卡移除、B 恢复已完成态、计数刷新
    const countsBeforeUndo = ui.state.counts;
    await ui.state.undoStack.pop().run(() => {});
    assert.equal(await req('openCard', { id: childC.id }), null, '撤销后子卡移除');
    assert.equal((await req('children', { parentId: cardB.id })).items.length, 0);
    const restored = await req('openCard', { id: cardB.id });
    assert.equal(restored.flags.dismissed, true, '撤销恢复原已完成态');
    assert.equal(restored.flags.pushEnabled, false);
    assert.equal(restored.flags.dueAt, dismissedB.flags.dueAt, '撤销恢复原到期时间');
    assert.ok(ui.state.counts > countsBeforeUndo);

    // B) 另一张卡 A 开启活动会话，但对非当前会话卡 B 制卡：不附带凭据
    const snapA = await req('reviewStart', { folderId: folder.id, mode: 'reading' });
    assert.equal(snapA.item?.id, cardA.id, '会话在手卡应为 A（B 已完成不参与）');
    const credA = { sessionId: snapA.sessionId, token: snapA.item.token };
    const ui2 = createUi(client, snapA);
    const reopenedB = await req('openCard', { id: cardB.id });
    ui2.setDraft(reopenedB.note);
    const beforeB2 = Date.now();
    ui2.creators.createExcerpt(ui2.state.draft, 'question', 'extract', 0, 9);
    await ui2.drain();
    creates = ui2.callsOf('create');
    assert.equal(creates.length, 1);
    assert.equal('readingSession' in creates[0].payload, false, '非当前会话卡制卡不得附带凭据');
    assert.equal(ui2.state.opened.length, 1, '非当前会话卡制卡照常打开新卡');
    assert.equal(ui2.sessionView.study, snapA, '不应覆盖 A 的工作区会话快照');
    const childC2 = (await req('children', { parentId: cardB.id })).items[0];
    assert.ok(childC2);
    const reactivated2 = await req('openCard', { id: cardB.id });
    assert.equal(reactivated2.flags.dismissed, false, '非当前会话卡直接制卡仍应再激活');
    assert.ok(reactivated2.flags.dueAt >= studyDayAt(beforeB2, 4, 1));
    const liveA = await req('reviewRefresh', { mode: 'reading' });
    assert.equal(liveA.item?.id, cardA.id);
    assert.equal(liveA.item?.token, credA.token);

    // 撤销这次制卡：子卡移除、B 恢复已完成、A 的会话快照与计数同步刷新
    const presentBeforeUndo = ui2.state.presentCalls;
    const countsBeforeUndo2 = ui2.state.counts;
    await ui2.state.undoStack.pop().run(() => {});
    assert.equal(await req('openCard', { id: childC2.id }), null);
    const restored2 = await req('openCard', { id: cardB.id });
    assert.equal(restored2.flags.dismissed, true, '撤销应恢复 B 的原已完成态');
    assert.equal(restored2.flags.pushEnabled, false);
    assert.ok(ui2.state.counts > countsBeforeUndo2, '撤销后刷新计数');
    assert.ok(ui2.state.presentCalls > presentBeforeUndo, '当前不在会话在手卡时应重新呈现会话');
    assert.equal(ui2.sessionView.study.item?.id, cardA.id);
    assert.equal(ui2.sessionView.study.item?.token, credA.token);

    await client.close();
    const st = readState(libDir, cardB.id);
    assert.equal(st.schema, 47);
    assert.equal(st.pending, null);
    assert.equal(st.undoSettings, 0);
  } finally {
    await client.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

test('T02-UI-6: 活动待办会话内制卡后 Ctrl+Z 撤销（undoCreation）闭合刷新会话快照与计数并留在 B', { timeout: 20000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 't02-ui6-'));
  const libDir = join(root, 'library');
  const client = await startClient(root, 'library');
  try {
    const { folder, card: cardB, req } = await setupDeck(client, 'UI-Deck6', 'Undo Session Body Text');
    const snap = await req('reviewStart', { folderId: folder.id, mode: 'reading' });
    assert.equal(snap.item?.id, cardB.id);
    const cred = { sessionId: snap.sessionId, token: snap.item.token };
    const ui = createUi(client, snap);
    const openedB = await req('openCard', { id: cardB.id });
    ui.setDraft(openedB.note);
    const flagsBefore = openedB.flags;

    ui.creators.createExcerpt(ui.state.draft, 'question', 'extract', 0, 4);
    await ui.drain();
    assert.equal(ui.callsOf('create')[0].payload.readingSession !== undefined, true);
    const child = (await req('children', { parentId: cardB.id })).items[0];
    assert.ok(child);
    assert.equal(ui.state.undoStack.length, 1, '应记录一次可撤销制卡');
    assert.equal(ui.state.opened.length, 0);

    const applyBefore = ui.state.applyCalls;
    const countsBefore = ui.state.counts;
    await ui.state.undoStack.pop().run(() => {});
    const undoCall = ui.callsOf('undoCreation').pop();
    assert.deepEqual(undoCall.payload, { id: child.id });
    assert.equal(await req('openCard', { id: child.id }), null, '撤销后子卡移除');
    assert.equal((await req('children', { parentId: cardB.id })).items.length, 0);
    const flagsAfter = (await req('openCard', { id: cardB.id })).flags;
    assert.equal(flagsAfter.dueAt, flagsBefore.dueAt, '撤销后 B 原排程恢复');
    assert.equal(flagsAfter.pushEnabled, true);
    assert.equal(ui.state.currentCardId, cardB.id, '撤销后仍留在 B');
    assert.equal(ui.state.opened.length, 0, '不强制重新打开 B');
    assert.equal(ui.state.presentCalls, 0, '当前已在 B 时不 present 跳卡');
    assert.ok(ui.state.applyCalls > applyBefore, '撤销后应用刷新快照');
    assert.ok(ui.state.counts > countsBefore, '撤销后刷新计数');
    assert.equal(ui.sessionView.study.item?.id, cardB.id);
    assert.equal(ui.sessionView.study.item?.token, cred.token, '撤销后令牌不变');

    await client.close();
    const st = readState(libDir, cardB.id);
    assert.equal(st.pending, null, '撤销后处理后待评价标记清除');
    assert.equal(st.undoSettings, 0, '撤销后恢复快照清理');
    assert.equal(st.logs, 0);
    assert.equal(st.row.reps, 0);
    assert.equal(st.schema, 47);
  } finally {
    await client.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

test('T02-UI-7: newNode wrapId 包父卡撤销（undoCreation）恢复位置与会话快照', { timeout: 20000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 't02-ui7-'));
  const libDir = join(root, 'library');
  const client = await startClient(root, 'library');
  try {
    const { folder, card: cardB, req } = await setupDeck(client, 'UI-Deck7', 'Wrap Undo Body Text');
    const snap = await req('reviewStart', { folderId: folder.id, mode: 'reading' });
    assert.equal(snap.item?.id, cardB.id);
    const cred = { sessionId: snap.sessionId, token: snap.item.token };
    const ui = createUi(client, snap);
    const openedB = await req('openCard', { id: cardB.id });
    ui.setDraft(openedB.note);
    const flagsBefore = openedB.flags;

    await newNode(ui.nodeDeps, 'topic', folder.id, undefined, undefined, { wrapId: cardB.id });
    assert.equal(ui.state.opened.length, 0, '带凭据 wrap 创建后留在 B');
    assert.equal(ui.sessionView.study.item?.id, cardB.id);
    assert.equal(ui.sessionView.study.item?.token, cred.token);
    const parentCard = (await req('children', { parentId: folder.id })).items.find(node => node.id !== cardB.id);
    assert.ok(parentCard);
    assert.equal((await req('get', { id: cardB.id })).parentId, parentCard.id);
    assert.equal(ui.state.undoStack.length, 1);

    const applyBefore = ui.state.applyCalls;
    const countsBefore = ui.state.counts;
    await ui.state.undoStack.pop().run(() => {});
    assert.equal(await req('openCard', { id: parentCard.id }), null);
    assert.equal((await req('get', { id: cardB.id })).parentId, folder.id, 'B 回到原位置');
    const flagsAfter = (await req('openCard', { id: cardB.id })).flags;
    assert.equal(flagsAfter.dueAt, flagsBefore.dueAt, 'B 原排程恢复');
    assert.equal(ui.state.opened.length, 0, '当前已在 B 时撤销不强制重开');
    assert.equal(ui.state.presentCalls, 0);
    assert.ok(ui.state.applyCalls > applyBefore);
    assert.ok(ui.state.counts > countsBefore);
    assert.equal(ui.sessionView.study.item?.id, cardB.id);
    assert.equal(ui.sessionView.study.item?.token, cred.token);

    await client.close();
    const st = readState(libDir, cardB.id);
    assert.equal(st.pending, null);
    assert.equal(st.undoSettings, 0);
    assert.equal(st.schema, 47);
  } finally {
    await client.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

test('自动推送制卡后额度已满，保留在手待评价卡且不再推送普通卡', { timeout: 30000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'reading-quota-excerpt-'));
  const client = await startClient(root, 'library');
  try {
    const { folder, req } = await setupDeck(client, '额度', 'Alpha Beta Gamma');
    await req('create', { kind: 'topic', parentId: folder.id, title: '另一张', content: 'Alpha Beta Gamma' });
    const config = await req('configGet');
    const quota = readingPerDay =>
      req('configSave', { settings: { ...config.settings, readingPerDay }, shortcuts: config.shortcuts });
    await quota(2);
    const start = await req('reviewStart', { folderId: folder.id, mode: 'reading' });
    assert.equal(start.counts.readingDue, 2);
    const next = await req('reviewGrade', {
      sessionId: start.sessionId,
      token: start.item.token,
      revision: start.item.revision,
      action: 'read',
    });
    const { id, token } = next.item;
    assert.notEqual(id, start.item.id);
    const ui = createUi(client, next);
    ui.setDraft((await req('openCard', { id })).note);
    ui.creators.createExcerpt(ui.state.draft, 'question', 'extract', 0, 5);
    await ui.drain();
    assert.equal(ui.callsOf('create').length, 1);
    assert.equal(ui.sessionView.study.item?.token, token);
    // 已推送处理一张，降低当日额度后仍须保留待评价卡，但同目录普通卡不得再推送。
    const other = (await req('create', { kind: 'topic', parentId: folder.id, title: '普通卡', content: '普通正文' })).node;
    await quota(1);
    assert.equal((await req('configGet')).settings.readingPerDay, 1);
    const live = await req('reviewRefresh', { mode: 'reading' });
    assert.equal(live.item?.id, id);
    assert.equal(live.item.token, token);
    assert.equal(live.counts.readingDue, 0);
    const restart = await req('reviewStart', { folderId: folder.id, mode: 'reading' });
    assert.equal(restart.item, null);
    await quota(2);
    assert.ok((await req('reviewStart', { folderId: folder.id, mode: 'reading' })).item);
    assert.equal((await req('openCard', { id: other.id })).flags.pushEnabled, true);
    await client.close();
    const st = readState(join(root, 'library'), id);
    assert.ok(st.pending);
    assert.equal(st.row.reps, 0);
    assert.equal(st.logs, 0);
    assert.equal(readState(join(root, 'library'), start.item.id).logs, 1);
  } finally {
    await client.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

test('待评价卡加入留存后退出会话，重开库恢复阅读点与视图，取消留存保留待评价状态', { timeout: 30000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'reading-view-hold-'));
  let client = await startClient(root, 'library');
  try {
    const { folder, card, req } = await setupDeck(client, '阅读位置', 'Alpha Beta Gamma Delta');
    const id = card.id;
    const start = await req('reviewStart', { folderId: folder.id, mode: 'reading' });
    assert.equal(start.item.id, id);
    const ui = createUi(client, start);
    ui.setDraft((await req('openCard', { id })).note);
    const points = serializeReadingPoints([{ id: 'mark', name: '重点', section: 'question', ranges: [{ start: 6, end: 10 }] }]);
    await req('settingSet', { key: readingPointsSettingKey(id), value: points });
    await req('settingSet', { key: cardViewStateKey(id), value: { position: 17 } });
    ui.creators.createExcerpt(ui.state.draft, 'question', 'extract', 0, 5);
    await ui.drain();
    const child = (await req('children', { parentId: id })).items[0];
    assert.equal(ui.sessionView.study.item?.id, id);
    const due = (await req('openCard', { id })).flags.dueAt;
    assert.ok(due > Date.now());
    await req('setCardHold', { id, hold: true });
    assert.notEqual((await req('reviewRefresh', { mode: 'reading' })).item?.id, id);
    await client.close();
    client = await startClient(root, 'library');
    const reopened = await client.request('openCard', { id });
    assert.equal(reopened.flags.hold, true);
    assert.equal(reopened.flags.pushEnabled, false);
    assert.deepEqual(normalizeStoredReadingPoints(reopened.readingPoints), points);
    const stored = normalizeCardViewState(reopened.viewState);
    assert.equal(resolveOpenViewPosition({ stored }), 17);
    assert.equal(resolveOpenViewPosition({ stored, explicitAnchorFrom: 6 }), 6);
    const other = await client.request('openCard', { id: child.id });
    assert.equal(other.readingPoints, null);
    assert.equal(other.viewState, null);
    await client.request('setCardHold', { id, hold: false });
    const restored = await client.request('openCard', { id });
    assert.equal(restored.flags.hold, false);
    assert.equal(restored.flags.pushEnabled, true);
    assert.equal(restored.flags.dueAt, due);
    assert.deepEqual(restored.readingPoints, points);
    assert.deepEqual(restored.viewState, { position: 17 });
    await client.close();
    const st = readState(join(root, 'library'), id);
    assert.equal(st.pending.childId, child.id);
    assert.equal(st.logs, 0);
    assert.equal(st.row.reps, 0);
  } finally {
    await client.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

test('复习卡留存后改型或撤销改型，重开库取消留存只进入一种合法队列', { timeout: 60000 }, async () => {
  for (const kind of ['topic', 'material']) {
    for (const undo of [false, true]) {
      const root = mkdtempSync(join(tmpdir(), 'held-kind-'));
      let client = await startClient(root, 'library');
      const req = (action, payload) => client.request(action, payload);
      try {
        const parentId = (await req('create', { kind: 'folder', parentId: null, title: '留存改型' })).node.id;
        const id = (await req('create', { kind: 'cloze', parentId, title: '检测卡', content: '问题', answer: '答案' })).node.id;
        const deckId = await req('zoneCreateContainer', { zone: 'review', title: '复习牌组' });
        await req('zoneMoveCards', { zone: 'review', cardIds: [id], containerId: deckId });
        const current = async mode => (await req('reviewStart', { folderId: mode === 'cards' ? deckId : parentId, mode })).item?.id;
        await req('setStudyEnabled', { id, enabled: true });
        await req('setCardHold', { id, hold: true });
        const changed = await req('changeKind', { id, kind });
        if (undo) await req('undoChangeKind', changed.kindChangeUndo);
        await client.close();
        client = await startClient(root, 'library');
        assert.equal((await req('openCard', { id })).flags.hold, true);
        for (const mode of ['cards', 'reading']) {
          assert.notEqual((await current(mode)), id);
        }
        await req('setCardHold', { id, hold: false });
        const { flags, note } = await req('openCard', { id });
        assert.equal(note.kind, undo ? 'cloze' : kind);
        assert.equal(flags.hold, false);
        assert.equal(flags.reviewEnabled, undo);
        assert.equal(flags.pushEnabled, !undo);
        for (const mode of ['cards', 'reading']) {
          assert.equal((await current(mode)) === id, mode === 'cards' ? undo : !undo);
        }
      } finally {
        await client.close().catch(() => {});
        rmSync(root, { recursive: true, force: true });
      }
    }
  }
});

test('留存判断和待办暂停的菜单、快捷键、会话动作和协议保持对应', async () => {
  const { API } = await import('typescript/unstable/sync');
  const { SyntaxKind: K } = await import('typescript/unstable/ast');
  const ui = join(REPO, 'src/ui');
  const html = require('node:fs').readFileSync(join(ui, 'index.html'), 'utf8');
  const files = ['app-boot', 'app-shortcuts', 'session', 'session-actions'].map(name =>
    join(ui, 'workspace', name + '.ts'),
  );
  const config = join(REPO, 'session-actions.virtual.json');
  const project = JSON.stringify({ files, compilerOptions: { noResolve: true, noLib: true, types: [] } });
  const api = new API({ fs: { readFile: name => resolve(name) === config ? project : undefined } });
  try {
    const snapshot = api.updateSnapshot({ openProjects: [config] });
    const { program } = snapshot.getProjects()[0];
    const [boot, shortcuts, session, handlers] = files.map(file => program.getSourceFile(file));
    const one = (nodes, predicate, label) => {
      const found = nodes.filter(predicate);
      assert.equal(found.length, 1, label);
      return found[0];
    };
    const named = (nodes, name) => one(nodes, node => node.name?.text === name, name);
    const expressions = fn => fn.body.statements.filter(s => s.kind === K.ExpressionStatement).map(s => s.expression);
    const buttonBindings = expressions(named(boot.statements, 'bindAppChromeAndBoot'));
    const install = one(expressions(named(shortcuts.statements, 'bindAppShortcuts')),
      e => e.expression?.text === 'installShortcuts', 'installShortcuts');
    const dispatch = named(install.arguments[0].properties, 'dispatch').initializer;
    assert.equal(dispatch.body.expression.expression.text, 'commands');
    const actions = one(named(shortcuts.statements, 'studyCommands').body.statements,
      s => s.kind === K.ReturnStatement, 'studyCommands').expression.properties;
    const methods = named(session.statements, 'StudySession').members;
    const presentation = expressions(named(methods, 'applyPresentation'));
    for (const [id, title, key, method, handler, action] of [
      ['study-pause', '留存判断', 'stopCard', 'toggleRetentionHold', 'toggleSessionCardHold', 'setCardHold'],
      ['study-pause-review', '待办暂停', 'pauseReview', 'pauseReviewToTodo', 'pauseSessionReview', 'pauseCard'],
    ]) {
      const button = one([...html.matchAll(/<button\b[^>]*>([^<]*)<\/button>/g)],
        match => match[0].includes('id="' + id + '"'), id);
      assert.equal(button[1], title);
      const hint = name => one(presentation, e =>
        e.expression?.text === name && e.arguments[0]?.text === id, id + ' ' + name).arguments;
      const label = hint('hint');
      assert.equal(label[1].expression.text, 't');
      assert.equal(label[1].arguments[0].text, title);
      assert.equal(label[2].text, key);
      assert.equal(hint('menuKey')[1].text, key);
      const click = one(buttonBindings, e => e.operatorToken?.kind === K.EqualsToken &&
        e.left.name?.text === 'onclick' && e.left.expression.expression?.text === '$' &&
        e.left.expression.arguments[0].text === id, id + ' onclick');
      const buttonCall = click.right.body.expression;
      assert.equal(buttonCall.expression.expression.text, 'deps');
      assert.equal(buttonCall.expression.name.text, 'session');
      assert.equal(buttonCall.name.text, method, id);
      const shortcutCall = named(actions, key).initializer.body.expression;
      assert.equal(shortcutCall.expression.text, 'session');
      assert.equal(shortcutCall.name.text, method, key);
      assert.deepEqual(expressions(named(methods, method)).map(e => e.expression?.text), [handler]);
      const calls = new Set();
      function visit(node) {
        if (node.kind === K.CallExpression && node.expression.name?.text === 'studyRequest' &&
            node.expression.expression?.text === 'host') calls.add(node.arguments[0].text);
        node.forEachChild(visit);
      }
      visit(named(handlers.statements, handler).body);
      assert.deepEqual([...calls].filter(c => c === 'setCardHold' || c === 'pauseCard'), [action]);
    }
    snapshot.dispose();
  } finally {
    api.close();
  }
});

test('快捷键按当前配置分发，会话评分、暂停、留存、单次按键和撤销互不串用', async t => {
  const { ui, mock } = require('./browser-shell.cjs');
  const { bindAppShortcuts } = await ui();
  mock(t);
  const handlers = [], calls = [];
  document.addEventListener = (name, fn) => {
    if (name === 'keydown') handlers.push(fn);
  };
  document.querySelector = () => null;
  const state = { study: { item: { id: 'card', kind: 'fsrs' } }, currentCardId: 'card', mode: 'review', hasTaggableCard: true };
  const shortcuts = {
    undoReview: 'Ctrl+Z', stopCard: 'Shift+-', pauseReview: 'Shift+1', buryCard: '=',
    again: '1', hard: '2', good: '3', easy: '4', cardTags: 'Ctrl+P',
  };
  const session = {
    study: state.study,
    grade: rating => calls.push(rating),
    toggleRetentionHold: () => calls.push('hold'),
    pauseReviewToTodo: () => calls.push('pause'),
    bury: () => calls.push('bury'),
  };
  bindAppShortcuts({
    state: { getState: () => state, getConfiguration: () => ({ shortcuts }) },
    ui: { session, ignoreKeysOn: () => null },
    services: { undoLatest: () => calls.push('undo'), redoLatest: () => calls.push('redo'), hideStudyMenu() {} },
    navigation: {}, actions: { toggleCardTags: () => calls.push('tags') },
  });
  const key = (code, flags = {}) => {
    let stopped = false;
    for (const listener of handlers) {
      listener({ code, key: code, target: { closest: selector => selector === '#workspace' ? {} : null },
        preventDefault() {}, stopImmediatePropagation() { stopped = true; }, ...flags });
      if (stopped) break;
    }
  };
  key('Digit1');
  session.answerShown = true;
  for (let i = 1; i <= 4; i++) key('Digit' + i);
  assert.deepEqual(calls.splice(0), [1, 2, 3, 4].map(rating => ({ rating })));
  key('Minus', { shiftKey: true });
  key('Digit1', { shiftKey: true });
  shortcuts.stopCard = 'F8';
  key('Minus', { shiftKey: true });
  key('F8');
  key('F8', { isComposing: true });
  state.editing = true;
  key('F8');
  state.editing = false;
  assert.deepEqual(calls.splice(0), ['hold', 'pause', 'hold']);
  for (const repeat of [false, true]) {
    key('Equal', { repeat });
    key('KeyP', { ctrlKey: true, repeat });
  }
  key('KeyZ', { ctrlKey: true });
  key('KeyY', { ctrlKey: true });
  key('KeyZ', { ctrlKey: true, shiftKey: true });
  shortcuts.cardTags = 'Ctrl+Y';
  key('KeyY', { ctrlKey: true });
  assert.deepEqual(calls, ['bury', 'tags', 'undo', 'redo', 'redo', 'tags']);
});

for (const mode of ['排程冲突', '写入失败', '子卡替换', '父卡移位', '普通父卡']) {
  test('新建父卡撤销整体保护：' + mode, { timeout: 20000 }, async t => {
    const { DatabaseSync } = require('node:sqlite');
    const { openLibraryV48 } = require(join(REPO, 'dist', 'storage-test.cjs'));
    const root = mkdtempSync(join(tmpdir(), 'wrap-undo-'));
    const dir = join(root, 'library');
    let client;
    t.after(async () => {
      await client?.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    });
    (await openLibraryV48(dir, join(root, 'backup'))).repository.close();
    client = await startClient(root, 'library');
    const { folder, card, req } = await setupDeck(client, 'Undo', 'Original body');
    const snap = await req('reviewStart', { folderId: folder.id, mode: 'reading' });
    const ui = createUi(client, snap);
    ui.setDraft((await req('openCard', { id: card.id })).note);
    if (mode === '普通父卡') {
      const child = (await req('create', { parentId: card.id, kind: 'topic', content: 'Child' })).node;
      await assert.rejects(req('undoCreation', { id: card.id, wrapId: child.id, parentId: folder.id }), /已有下级/);
      assert.equal((await req('get', { id: child.id })).parentId, card.id);
      return;
    }
    if (mode === '写入失败') {
      ui.creators.createParentAbove('topic', ui.state.draft, 'question', 0, 4, true);
      await ui.drain();
    } else {
      await newNode(ui.nodeDeps, 'topic', folder.id, undefined, undefined, { wrapId: card.id });
    }
    const parentId = (await req('get', { id: card.id })).parentId;
    assert.notEqual(parentId, folder.id);
    const undo = ui.state.undoStack.pop();
    const sql = fn => {
      const db = new DatabaseSync(join(dir, 'library.sqlite'));
      try { return fn(db); } finally { db.close(); }
    };
    let childId = card.id, outerId = folder.id;
    if (mode === '排程冲突') {
      const { sessionId, item } = ui.sessionView.study;
      await req('reviewGrade', { sessionId, token: item.token, revision: item.revision, action: 'dismiss' });
    } else if (mode === '写入失败') {
      sql(db => db.exec("CREATE TRIGGER stop_undo BEFORE UPDATE ON creation_undo BEGIN SELECT RAISE(ABORT,'stop-undo'); END"));
    } else if (mode === '子卡替换') {
      await req('move', { id:card.id, parentId:folder.id });
      childId = (await req('create', { parentId, kind:'topic', content:'Replacement' })).node.id;
    } else {
      outerId = (await req('create', { parentId: null, kind:'folder', title:'Other' })).node.id;
      await req('move', { id:parentId, parentId:outerId });
    }
    const before = readState(dir, card.id);
    let applied = false;
    await assert.rejects(undo.run(() => { applied = true; }),
      mode === '写入失败' ? /stop-undo/ : mode === '排程冲突' ? /排程已变化/ : /原始操作已改变/);
    assert.equal(applied, false);
    assert.equal(ui.callsOf('restoreMove').length, 0);
    assert.equal((await req('get', { id: childId })).parentId, parentId);
    assert.equal((await req('get', { id: parentId })).parentId, outerId);
    assert.deepEqual(readState(dir, card.id), before);
    await client.close();
    client = undefined;
    sql(db => {
      assert.equal(db.prepare('SELECT parent_id FROM nodes WHERE id=?').get(childId).parent_id, parentId);
      assert.equal(db.prepare('SELECT undone_at FROM creation_undo WHERE node_id=?').get(parentId).undone_at, null);
      if (mode === '写入失败') db.exec('DROP TRIGGER stop_undo');
    });
    if (mode !== '写入失败') return;
    client = await startClient(root, 'library');
    await client.request('undoCreation', { id: parentId });
    assert.equal((await client.request('get', { id:card.id })).parentId, folder.id);
    assert.equal(await client.request('get', { id:parentId }), null);
    await assert.rejects(client.request('undoCreation', { id:parentId }), /已撤销/);
  });
}
