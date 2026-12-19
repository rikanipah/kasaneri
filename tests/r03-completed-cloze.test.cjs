const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, rmSync } = require('node:fs');
const os = require('node:os');
const { join, resolve } = require('node:path');
const vm = require('node:vm');
const esbuild = require('esbuild');
const {
  Repository,
  StudyService,
  CardCatalog,
  DEFAULT_SETTINGS,
} = require('../dist/storage-test.cjs');

DEFAULT_SETTINGS.learnAheadMinutes = 0;
DEFAULT_SETTINGS.directoryDispersion = false;
DEFAULT_SETTINGS.learningStepFuzz = false;
DEFAULT_SETTINGS.reviewFuzz = false;

const ROOT = resolve(__dirname, '..');
const DEFAULT_REVIEW_DECK_ID = 'review-deck:default';

function loadTsModule(relPath) {
  const result = esbuild.buildSync({
    entryPoints: [join(ROOT, relPath)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    external: ['node:*'],
  });
  const mod = { exports: {} };
  const fn = new Function('require', 'module', 'exports', '__filename', '__dirname', result.outputFiles[0].text);
  fn(require, mod, mod.exports, join(ROOT, relPath), ROOT);
  return mod.exports;
}

const { enrollSessionCard, pauseSessionReview } = loadTsModule('src/ui/workspace/session-actions.ts');
const { renderStudyBar } = loadTsModule('src/ui/primitives/study-controls.ts');
const { showContextMenu } = loadTsModule('src/ui/primitives/context-menu.ts');
const { highlightBrowserSelection } = loadTsModule('src/ui/browser/browser-layout.ts');
const { STUDY_HANDLERS } = loadTsModule('src/worker/handlers/study.ts');
const { READING_HANDLERS } = loadTsModule('src/worker/handlers/reading.ts');

class MockClassList {
  constructor() {
    this.set = new Set();
  }
  add(...names) {
    for (const n of names) if (n) this.set.add(n);
  }
  remove(...names) {
    for (const n of names) this.set.delete(n);
  }
  toggle(name, force) {
    if (force === undefined) {
      if (this.set.has(name)) {
        this.set.delete(name);
        return false;
      }
      this.set.add(name);
      return true;
    }
    if (force) this.set.add(name);
    else this.set.delete(name);
    return !!force;
  }
  contains(name) {
    return this.set.has(name);
  }
}

class MockElement {
  constructor(tagName, id = '') {
    this.tagName = tagName.toUpperCase();
    this.id = id;
    this.children = [];
    this.dataset = {};
    this.attributes = new Map();
    this.style = {};
    this.classList = new MockClassList();
    this.className = '';
    this.hidden = false;
    this.disabled = false;
    this.textContent = '';
    this.title = '';
    this.type = '';
    this.onclick = null;
    this.offsetWidth = 120;
    this.offsetHeight = 160;
    this.isConnected = true;
  }
  append(...nodes) {
    for (const node of nodes) this.children.push(node);
  }
  replaceChildren(...nodes) {
    this.children = [...nodes];
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }
  getAttribute(name) {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name) {
    this.attributes.delete(name);
  }
  querySelectorAll(selector) {
    const out = [];
    const walk = el => {
      for (const child of el.children) {
        if (matches(child, selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function matches(el, selector) {
  if (selector === 'button') return el.tagName === 'BUTTON';
  if (selector === 'button:not([hidden])') return el.tagName === 'BUTTON' && !el.hidden;
  if (selector === '[data-enroll-card]') return 'enrollCard' in el.dataset;
  return false;
}

function withMockDom(ids, run) {
  const prevDoc = globalThis.document;
  const prevInnerW = globalThis.innerWidth;
  const prevInnerH = globalThis.innerHeight;
  const byId = new Map();
  for (const id of ids) byId.set(id, new MockElement('div', id));
  const body = new MockElement('body', 'body');
  globalThis.innerWidth = 1280;
  globalThis.innerHeight = 800;
  globalThis.document = {
    body,
    title: '',
    getElementById(id) {
      return byId.get(id) ?? null;
    },
    createElement(tag) {
      return new MockElement(tag);
    },
  };
  try {
    return run(byId);
  } finally {
    globalThis.document = prevDoc;
    globalThis.innerWidth = prevInnerW;
    globalThis.innerHeight = prevInnerH;
  }
}

function createTempRepo() {
  const dir = mkdtempSync(join(os.tmpdir(), 'kn-r03-test-'));
  const db = new Repository(dir);
  return {
    db,
    cleanup() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function createWorkerDispatch(db, study) {
  const ctx = {
    repository: db,
    study,
    directory: { invalidate() {} },
  };
  const handlers = { ...STUDY_HANDLERS, ...READING_HANDLERS };
  return (action, payload = {}) => {
    const handler = handlers[action];
    if (!handler) throw Error(`Missing worker handler: ${action}`);
    return handler(ctx, payload, payload);
  };
}

for (const stale of [false, true]) {
  test('暂停撤销按原卡回读界面标记，' + (stale ? '新排程保留待办暂停' : '正常恢复复习'), async t => {
    const { db, cleanup } = createTempRepo();
    t.after(cleanup);
    const now = Date.now() + 60000;
    const study = await StudyService.create(db, () => now);
    const dispatch = createWorkerDispatch(db, study);
    const parentId = db.create({ kind: 'folder', title: '暂停撤销' }).node.id;
    await study.hierarchyChanged();
    const { id } = db.create({ parentId, kind: 'cloze', title: '原卡', content: '题目', answer: '答案' }).node;
    study.register(id);
    study.setEnabled(id, true);
    let task, undo, message;
    const patches = [];
    const noop = () => {};
    const host = {
      study: study.startDeck(parentId, 'cards'),
      studyRequest: dispatch,
      present: noop,
      deps: {
        views: { tree: () => ({ reveal: noop }) },
        ui: { hideStudyMenu: noop, applyCardBadge: noop, flashCardNotice: noop },
        state: { patchCardFlags: (key, flags) => patches.push([key, flags]) },
        services: {
          enqueue: fn => { task = fn(); }, save: noop, recordUndo: entry => { undo = entry; },
          message: text => { message = text; },
        },
      },
    };
    assert.equal(host.study.item.id, id);
    pauseSessionReview(host);
    await task;
    assert.equal(undo.cardId, id);
    assert.deepEqual(patches, [[id, study.nodeState(id)]]);
    const due = () => db.query('SELECT due_at FROM review_cards WHERE node_id=?').get(id).due_at;
    if (stale) db.query('UPDATE review_cards SET enabled=1,due_at=due_at+100,revision=revision+1 WHERE node_id=?').run(id);
    const expectedDue = due();
    let applied = 0;
    await undo.run(() => applied++);
    assert.equal(applied, 1);
    assert.equal(Boolean(host.study.pauseUndoStale), stale);
    assert.equal(due(), expectedDue);
    const actual = study.nodeState(id);
    assert.deepEqual(patches.slice(1), [[id, actual]]);
    assert.equal(actual.reviewEnabled, !stale);
    assert.equal(actual.pushEnabled, stale);
    assert.match(message, stale ? /保持待办暂停/ : /恢复暂停前的排程/);
  });
}

function makeCompletedCard(db, study, folderId, kind, title, content, priority = 8) {
  const node = db.create({ parentId: folderId, kind, title }).node;
  db.save({ id: node.id, revision: node.revision, content, answer: '' });
  study.register(node.id);
  study.setPriority(node.id, priority);
  const reading = study.startDeck(folderId, 'reading');
  const focused = reading.item?.id === node.id ? reading : study.focus(node.id, 'reading');
  assert.equal(focused.item.id, node.id);
  study.grade({
    sessionId: focused.sessionId,
    token: focused.item.token,
    revision: focused.item.revision,
    action: 'dismiss',
  });
  study.stop('reading');
  assert.equal(study.nodeState(node.id).dismissed, true, `${kind} 完成前应处于 dismissed=true`);
  assert.equal(study.nodeState(node.id).pushEnabled, false);
  return db.getNode(node.id);
}

function readingLogActions(db, nodeId) {
  return db
    .query('SELECT action, undone_at FROM reading_log WHERE node_id=? ORDER BY reviewed_at ASC')
    .all(nodeId)
    .map(r => ({ action: r.action, undoneAt: r.undone_at }));
}

function flushMicrotasks() {
  return new Promise(resolvePromise => setImmediate(resolvePromise));
}

test('R03-1: 已完成的 topic 与 material 转 cloze 保留已完成态、历史、优先度与牌组归属，不自动推送也不自动进复习', async () => {
  const env = createTempRepo();
  const now = Date.now() + 60_000;
  try {
    const { db } = env;
    const study = await StudyService.create(db, () => now);
    const deckFolder = db.create({ kind: 'folder', title: 'R03目录' }).node;
    const customDeck = db.zones.createContainer('review', 'R03自定义牌组', null);
    await study.hierarchyChanged();

    for (const sourceKind of ['topic', 'material']) {
      // 无既有牌组的新卡分支
      const cardNoDeck = makeCompletedCard(
        db,
        study,
        deckFolder.id,
        sourceKind,
        `已完成${sourceKind}-默认牌组`,
        `正文内容 ${sourceKind} A`,
        8,
      );
      study.changeKind(cardNoDeck.id, 'cloze');

      const stateNoDeck = study.nodeState(cardNoDeck.id);
      assert.equal(db.getNode(cardNoDeck.id).kind, 'cloze');
      assert.equal(db.getNode(cardNoDeck.id).priority, 8, '手动优先度应保持 8');
      assert.equal(stateNoDeck.priority, 8);
      assert.equal(stateNoDeck.dismissed, true, `${sourceKind} 转 cloze 后应保持 dismissed=true`);
      assert.equal(stateNoDeck.pushEnabled, false, `${sourceKind} 转 cloze 后不得恢复待办推送`);
      assert.equal(stateNoDeck.reviewEnabled, false, `${sourceKind} 转 cloze 后不得自动进入复习`);
      assert.deepEqual(readingLogActions(db, cardNoDeck.id), [{ action: 'dismiss', undoneAt: null }]);
      assert.equal(
        db.query('SELECT review_deck_id FROM review_cards WHERE node_id=?').get(cardNoDeck.id).review_deck_id,
        DEFAULT_REVIEW_DECK_ID,
      );

      // 既有牌组归属分支：先建立牌组归属，再完成并转 cloze
      const cardWithDeck = db.create({ parentId: deckFolder.id, kind: 'cloze', title: `既有牌组${sourceKind}` }).node;
      db.save({ id: cardWithDeck.id, revision: cardWithDeck.revision, content: `题目 ${sourceKind} B`, answer: '答案B' });
      study.register(cardWithDeck.id, customDeck);
      study.changeKind(cardWithDeck.id, sourceKind);
      study.setPriority(cardWithDeck.id, 8);
      const rs = study.startDeck(deckFolder.id, 'reading');
      const foc = rs.item?.id === cardWithDeck.id ? rs : study.focus(cardWithDeck.id, 'reading');
      study.grade({
        sessionId: foc.sessionId,
        token: foc.item.token,
        revision: foc.item.revision,
        action: 'dismiss',
      });
      study.stop('reading');
      study.changeKind(cardWithDeck.id, 'cloze');

      const stateWithDeck = study.nodeState(cardWithDeck.id);
      assert.equal(stateWithDeck.dismissed, true, `${sourceKind}(既有牌组) 转 cloze 后应保持 dismissed=true`);
      assert.equal(stateWithDeck.pushEnabled, false);
      assert.equal(stateWithDeck.reviewEnabled, false);
      assert.equal(stateWithDeck.priority, 8);
      assert.equal(
        db.query('SELECT review_deck_id FROM review_cards WHERE node_id=?').get(cardWithDeck.id).review_deck_id,
        customDeck,
        '既有牌组位置应保持不变',
      );
    }

    // 确认待办自动推送与复习队列都不会自动推出上述已完成转检测卡
    const readingSnap = study.startDeck(deckFolder.id, 'reading');
    assert.equal(readingSnap.item, null, '已完成转检测卡不得进入待办自动推送 candidates');
    assert.equal(readingSnap.counts.readingDue, 0);
    study.stop('reading');

    const reviewSnap = study.start(null, 'cards');
    assert.equal(reviewSnap.item, null, '已完成转检测卡不得自动进入复习');
    study.stop('cards');
  } finally {
    env.cleanup();
  }
});

test('R03-2: 空答案允许加入与补全后双显式入口（右键菜单 + 浏览卡片）加入复习、解除 dismissed 及撤销恢复闭合', async () => {
  const env = createTempRepo();
  const now = Date.now() + 60_000;
  try {
    const { db } = env;
    const study = await StudyService.create(db, () => now);
    const catalog = new CardCatalog(db, () => now);
    const dispatch = createWorkerDispatch(db, study);
    const deckFolder = db.create({ kind: 'folder', title: 'R03显式入口' }).node;
    const customDeck = db.zones.createContainer('review', 'R03专属牌组', null);
    await study.hierarchyChanged();

    // 1) 右键菜单入口（topic -> cloze，无既有牌组）
    const cardMenu = makeCompletedCard(db, study, deckFolder.id, 'topic', '菜单入口卡', '问题内容-菜单', 8);
    study.changeKind(cardMenu.id, 'cloze');

    // 空答案时允许显式加入复习，撤销后恢复已完成状态。
    const emptyRow = catalog.list({ query: '菜单入口卡', kinds: [], statuses: [] }).items.find(r => r.id === cardMenu.id);
    assert.ok(emptyRow, 'CardCatalog 应能查到该卡');
    assert.equal(Boolean(emptyRow.reviewReady), true, '空答案检测卡允许加入复习');

    withMockDom(['browser-enabled', 'browser-resume', 'browser-move', 'browser-export', 'browser-delete', 'browser-selection'], byId => {
      const titleEl = new MockElement('div', 'browser-title');
      highlightBrowserSelection({
        zone: 'main',
        folderId: null,
        selectedIds: new Set([cardMenu.id]),
        nodes: new Map([[cardMenu.id, emptyRow]]),
        hasExportCards: false,
        pickOptions: null,
        total: 1,
        title: titleEl,
        element: id => byId.get(id),
        selectedCards: () => [emptyRow],
        enabled: row => row.enabled,
        runAction: () => {},
        finishSelection: async () => {},
      });
      assert.equal(byId.get('browser-enabled').textContent, '加入复习');
      assert.equal(byId.get('browser-enabled').disabled, false, '空答案时浏览卡片加入复习按钮应可用');
    });

    const emptyChange = dispatch('setStudyEnabled', { id: cardMenu.id, enabled: true });
    assert.equal(study.nodeState(cardMenu.id).reviewEnabled, true);
    assert.equal(study.nodeState(cardMenu.id).dismissed, false);
    dispatch('restoreStudyEnabledBatch', { changes: [emptyChange] });
    assert.equal(study.nodeState(cardMenu.id).dismissed, true);
    assert.equal(study.nodeState(cardMenu.id).reviewEnabled, false);

    // 补全答案后：通过真实 showContextMenu 点击「加入复习」并撤销
    const latestMenu = db.getNode(cardMenu.id);
    db.save({ id: latestMenu.id, revision: latestMenu.revision, content: latestMenu.content, answer: '完整答案-菜单' });
    study.invalidate();

    let recordedMenuUndo = null;
    let lastPatchedFlags = null;
    await withMockDom(['context-menu'], async byId => {
      const deps = {
        services: {
          ask: async () => null,
          request: async () => null,
          studyRequest: async (action, payload) => dispatch(action, payload),
          enqueue: async fn => fn(),
          save: async () => {},
          message: () => {},
          recordUndo: entry => {
            recordedMenuUndo = entry;
          },
        },
        views: {
          currentCardId: () => cardMenu.id,
          session: {
            study: null,
            start: async () => {},
            present: async () => {},
            applyPresentation: () => {},
            renderControls: () => {},
            refreshSnapshot: async () => null,
          },
          tree: { selectedForMove: () => [] },
          focusInTree: null,
          treeRefresh: async () => {},
          browser: { visible: false, refresh: () => {}, hasConflict: () => false, openConflict: () => {} },
        },
        nodes: {
          showSelectionMenu: () => {},
          showMovePicker: () => {},
          setActiveFolder: () => {},
          newNode: async () => {},
          rename: async () => {},
          remove: async () => {},
          open: async () => {},
        },
        actions: {
          openStatistics: async () => {},
          openDeckSettings: async () => {},
          openCardInfo: async () => {},
          prerequisiteItems: () => [],
          createRelated: () => {},
          convertToRelated: () => {},
          launchCurrent: async () => {},
          setLaunch: async () => {},
          loadLaunch: async () => undefined,
          openTerminal: () => {},
        },
        refresh: {
          counts: async () => {},
          anchors: async () => {},
          relations: async () => {},
          patchCardFlags: (_id, patch) => {
            lastPatchedFlags = patch;
          },
          applyCardBadge: () => {},
        },
      };
      showContextMenu(deps, db.getNode(cardMenu.id), { clientX: 10, clientY: 10 }, false);
      await flushMicrotasks();
      const toggleBtn = byId
        .get('context-menu')
        .querySelectorAll('button')
        .find(b => b.dataset.action === '加入／暂停复习');
      assert.ok(toggleBtn, '右键菜单应存在加入／暂停复习项');
      assert.equal(toggleBtn.textContent, '加入复习');
      assert.equal(toggleBtn.disabled, false);
      toggleBtn.onclick();
      await flushMicrotasks();
    });

    // 加入复习后：reviewEnabled=true, dismissed=false, reading_log 保留, priority=8
    const afterMenuEnroll = study.nodeState(cardMenu.id);
    assert.equal(afterMenuEnroll.reviewEnabled, true, '右键加入复习后 reviewEnabled 应为 true');
    assert.equal(afterMenuEnroll.pushEnabled, false);
    assert.equal(afterMenuEnroll.dismissed, false, '加入复习成功后 dismissed 必须解除为 false');
    assert.equal(afterMenuEnroll.priority, 8);
    assert.deepEqual(readingLogActions(db, cardMenu.id), [{ action: 'dismiss', undoneAt: null }]);
    assert.equal(lastPatchedFlags?.dismissed, false, '工作区状态徽标缓存也应同步更新 dismissed=false');
    assert.ok(recordedMenuUndo, '右键加入复习应记录可撤销项');

    // 撤销右键加入复习：应恢复 reviewEnabled=false, pushEnabled=false, dismissed=true，且不进待办推送
    await recordedMenuUndo.run(() => {});
    const afterMenuUndo = study.nodeState(cardMenu.id);
    assert.equal(afterMenuUndo.reviewEnabled, false, '撤销后 reviewEnabled 应恢复 false');
    assert.equal(afterMenuUndo.pushEnabled, false, '撤销后 pushEnabled 应恢复 false（不得泄漏回待办）');
    assert.equal(afterMenuUndo.dismissed, true, '撤销后 dismissed 应恢复 true');
    const readingAfterMenuUndo = study.startDeck(deckFolder.id, 'reading');
    assert.equal(readingAfterMenuUndo.item, null, '撤销后仍不得进入待办自动推送');
    study.stop('reading');

    // 2) 浏览卡片入口（material -> cloze，既有牌组归属）
    const cardBrowser = db.create({ parentId: deckFolder.id, kind: 'cloze', title: '浏览入口卡' }).node;
    db.save({ id: cardBrowser.id, revision: cardBrowser.revision, content: '问题-浏览', answer: '答案-浏览' });
    study.register(cardBrowser.id, customDeck);
    study.changeKind(cardBrowser.id, 'material');
    study.setPriority(cardBrowser.id, 8);
    const rsB = study.startDeck(deckFolder.id, 'reading');
    const focB = rsB.item?.id === cardBrowser.id ? rsB : study.focus(cardBrowser.id, 'reading');
    study.grade({
      sessionId: focB.sessionId,
      token: focB.item.token,
      revision: focB.item.revision,
      action: 'dismiss',
    });
    study.stop('reading');
    study.changeKind(cardBrowser.id, 'cloze');
    const latestB = db.getNode(cardBrowser.id);
    db.save({ id: latestB.id, revision: latestB.revision, content: '问题-浏览', answer: '完整答案-浏览' });
    study.invalidate();

    const readyRow = catalog.list({ query: '浏览入口卡', kinds: [], statuses: [] }).items.find(r => r.id === cardBrowser.id);
    assert.ok(readyRow);
    assert.equal(Boolean(readyRow.reviewReady), true);
    withMockDom(['browser-enabled', 'browser-resume', 'browser-move', 'browser-export', 'browser-delete', 'browser-selection'], byId => {
      const titleEl = new MockElement('div', 'browser-title');
      highlightBrowserSelection({
        zone: 'main',
        folderId: null,
        selectedIds: new Set([cardBrowser.id]),
        nodes: new Map([[cardBrowser.id, readyRow]]),
        hasExportCards: false,
        pickOptions: null,
        total: 1,
        title: titleEl,
        element: id => byId.get(id),
        selectedCards: () => [readyRow],
        enabled: row => row.enabled,
        runAction: () => {},
        finishSelection: async () => {},
      });
      assert.equal(byId.get('browser-enabled').textContent, '加入复习');
      assert.equal(byId.get('browser-enabled').disabled, false, '补全答案后浏览卡片加入复习按钮应启用');
    });

    const batchChanges = dispatch('setStudyEnabledBatch', { ids: [cardBrowser.id], enabled: true });
    assert.equal(batchChanges.length, 1);
    const afterBrowserEnroll = study.nodeState(cardBrowser.id);
    assert.equal(afterBrowserEnroll.reviewEnabled, true);
    assert.equal(afterBrowserEnroll.dismissed, false);
    assert.equal(afterBrowserEnroll.priority, 8);
    assert.equal(
      db.query('SELECT review_deck_id FROM review_cards WHERE node_id=?').get(cardBrowser.id).review_deck_id,
      customDeck,
      '浏览卡片加入复习后应保留既有牌组位置',
    );

    // 浏览卡片撤销（restoreStudyEnabledBatch）
    dispatch('restoreStudyEnabledBatch', { changes: batchChanges });
    const afterBrowserUndo = study.nodeState(cardBrowser.id);
    assert.equal(afterBrowserUndo.reviewEnabled, false);
    assert.equal(afterBrowserUndo.pushEnabled, false);
    assert.equal(afterBrowserUndo.dismissed, true);
  } finally {
    env.cleanup();
  }
});

test('R03-3: 快捷键 Alt+5 正反对照（已完成卡会话外与聚焦均屏蔽且不暴露入口；普通待办与待办暂停检测卡照常生效）', async () => {
  const env = createTempRepo();
  const now = Date.now() + 60_000;
  try {
    const { db } = env;
    const study = await StudyService.create(db, () => now);
    const dispatch = createWorkerDispatch(db, study);
    const deckFolder = db.create({ kind: 'folder', title: 'R03快捷键' }).node;
    await study.hierarchyChanged();

    // 1. 已完成转检测卡
    const completedCloze = makeCompletedCard(db, study, deckFolder.id, 'topic', '已完成检测', '已完成题目', 8);
    study.changeKind(completedCloze.id, 'cloze');
    const cNode = db.getNode(completedCloze.id);
    db.save({ id: cNode.id, revision: cNode.revision, content: '已完成题目', answer: '已完成答案' });
    study.invalidate();

    // 2. 普通未完成待办检测卡
    const normalCloze = db.create({ parentId: deckFolder.id, kind: 'cloze', title: '普通待办检测' }).node;
    db.save({ id: normalCloze.id, revision: normalCloze.revision, content: '普通题目', answer: '普通答案' });
    study.register(normalCloze.id);

    // 3. 待办暂停检测卡（曾进复习并评分，再暂停回到待办）
    const pausedCloze = db.create({ parentId: deckFolder.id, kind: 'cloze', title: '待办暂停检测' }).node;
    db.save({ id: pausedCloze.id, revision: pausedCloze.revision, content: '暂停题目', answer: '暂停答案' });
    study.register(pausedCloze.id);
    study.setEnabled(pausedCloze.id, true);
    const revSnap = study.start(null, 'cards');
    const revFocus = revSnap.item?.id === pausedCloze.id ? revSnap : study.focus(pausedCloze.id, 'cards');
    study.grade({
      sessionId: revFocus.sessionId,
      token: revFocus.item.token,
      revision: revFocus.item.revision,
      rating: 3,
    });
    study.stop('cards');
    study.setEnabled(pausedCloze.id, false);
    assert.equal(study.nodeState(pausedCloze.id).pushEnabled, true);
    assert.equal(study.nodeState(pausedCloze.id).reviewEnabled, false);
    assert.equal(study.nodeState(pausedCloze.id).dismissed, false);

    // A. 会话外：Alt+5 (enrollSessionCard) 不触发
    let calledOutside = 0;
    enrollSessionCard(
      {
        study: null,
        busy: false,
        editing: false,
        deps: {
          views: { current: () => ({ note: db.getNode(completedCloze.id) }) },
          services: { enqueue: async fn => fn(), save: async () => {}, recordUndo: () => {}, refreshCounts: async () => {} },
        },
        studyRequest: async () => {
          calledOutside++;
          return {};
        },
        renderControls: () => {},
        present: async () => {},
        applyPresentation: () => {},
      },
      completedCloze.id,
    );
    await flushMicrotasks();
    assert.equal(calledOutside, 0, '会话外 Alt+5 不应触发');

    // B. 待办会话中主动定位聚焦（focus）已完成转检测卡
    study.startDeck(deckFolder.id, 'reading');
    const focusedCompleted = study.focus(completedCloze.id, 'reading');
    assert.equal(focusedCompleted.item.id, completedCloze.id);
    assert.equal(focusedCompleted.item.dismissed, true, '聚焦已完成转检测卡时快照应标记 dismissed=true');

    // 待办操作栏不得暴露 Alt+5 加入复习按钮
    withMockDom(
      [
        'study-controls',
        'highlight-controls',
        'card-tags',
        'study-buttons',
        'study-more',
        'study-bury',
        'study-priority',
        'study-edit',
        'study-pause',
        'study-undo',
        'study-counts',
        'study-status-text',
      ],
      byId => {
        renderStudyBar(
          {
            study: focusedCompleted,
            current: db.getNode(completedCloze.id),
            pinnedReturnCardId: null,
            answerShown: false,
            busy: false,
            editing: false,
            canUndo: false,
            highlights: { extract: true, cloze: true, topic: true, related: true },
          },
          {
            shortcutTitle: l => l,
            ratingAvailable: () => true,
            grade: () => {},
            revealAnswer: () => {},
            returnToCard: () => {},
            returnToPinnedCard: () => {},
            clearPinnedReturnCard: () => {},
            refresh: () => {},
            enroll: () => {},
          },
        );
        const enrollBtn = byId.get('study-buttons').querySelector('[data-enroll-card]');
        assert.equal(enrollBtn, null, '待办操作栏不得向已完成检测卡暴露 Alt+5 加入复习入口');
      },
    );

    // enrollSessionCard 对聚焦的已完成卡不触发
    let calledOnFocusedCompleted = 0;
    enrollSessionCard(
      {
        study: focusedCompleted,
        busy: false,
        editing: false,
        deps: {
          views: { current: () => ({ note: db.getNode(completedCloze.id) }) },
          services: { enqueue: async fn => fn(), save: async () => {}, recordUndo: () => {}, refreshCounts: async () => {} },
        },
        studyRequest: async () => {
          calledOnFocusedCompleted++;
          return {};
        },
        renderControls: () => {},
        present: async () => {},
        applyPresentation: () => {},
      },
      completedCloze.id,
    );
    await flushMicrotasks();
    assert.equal(calledOnFocusedCompleted, 0, '聚焦已完成检测卡时 enrollSessionCard 不得发送 enrollReadingCard');

    // 直接调用 Worker enrollReadingCard 也必须拒绝
    assert.throws(
      () =>
        dispatch('enrollReadingCard', {
          id: completedCloze.id,
          sessionId: focusedCompleted.sessionId,
          token: focusedCompleted.item.token,
          revision: focusedCompleted.item.revision,
          memoryMode: 'preserve',
        }),
      /已完成|复习状态已改变/,
      'Worker enrollReadingCard 必须拒绝已完成检测卡',
    );
    assert.equal(study.nodeState(completedCloze.id).reviewEnabled, false);
    assert.equal(study.nodeState(completedCloze.id).dismissed, true);

    // C. 正向对照 1：普通待办检测卡 Alt+5 照常生效
    const focusedNormal = study.focus(normalCloze.id, 'reading');
    assert.ok(!focusedNormal.item.dismissed);
    withMockDom(
      [
        'study-controls',
        'highlight-controls',
        'card-tags',
        'study-buttons',
        'study-more',
        'study-bury',
        'study-priority',
        'study-edit',
        'study-pause',
        'study-undo',
        'study-counts',
        'study-status-text',
      ],
      byId => {
        renderStudyBar(
          {
            study: focusedNormal,
            current: db.getNode(normalCloze.id),
            pinnedReturnCardId: null,
            answerShown: false,
            busy: false,
            editing: false,
            canUndo: false,
            highlights: { extract: true, cloze: true, topic: true, related: true },
          },
          {
            shortcutTitle: l => l,
            ratingAvailable: () => true,
            grade: () => {},
            revealAnswer: () => {},
            returnToCard: () => {},
            returnToPinnedCard: () => {},
            clearPinnedReturnCard: () => {},
            refresh: () => {},
            enroll: () => {},
          },
        );
        const enrollBtn = byId.get('study-buttons').querySelector('[data-enroll-card]');
        assert.ok(enrollBtn, '普通待办检测卡应显示加入复习按钮');
      },
    );
    let normalEnrolled = false;
    enrollSessionCard(
      {
        study: focusedNormal,
        busy: false,
        editing: false,
        deps: {
          views: { current: () => ({ note: db.getNode(normalCloze.id) }) },
          services: { enqueue: async fn => fn(), save: async () => {}, recordUndo: () => {}, refreshCounts: async () => {} },
        },
        studyRequest: async (action, payload) => {
          normalEnrolled = true;
          return dispatch(action, payload);
        },
        renderControls: () => {},
        present: async () => {},
        applyPresentation: () => {},
      },
      normalCloze.id,
    );
    await flushMicrotasks();
    assert.equal(normalEnrolled, true);
    assert.equal(study.nodeState(normalCloze.id).reviewEnabled, true);

    // D. 正向对照 2：待办暂停检测卡 Alt+5 照常生效
    const focusedPaused = study.focus(pausedCloze.id, 'reading');
    assert.ok(!focusedPaused.item.dismissed);
    dispatch('enrollReadingCard', {
      id: pausedCloze.id,
      sessionId: focusedPaused.sessionId,
      token: focusedPaused.item.token,
      revision: focusedPaused.item.revision,
      memoryMode: 'preserve',
    });
    assert.equal(study.nodeState(pausedCloze.id).reviewEnabled, true);
    study.stop('reading');
  } finally {
    env.cleanup();
  }
});

test('R03-4: 既有记忆分支（保留/重置/取消）与留存判断（hold）限制不被绕过', async () => {
  const env = createTempRepo();
  const now = Date.now() + 60_000;
  try {
    const { db } = env;
    const study = await StudyService.create(db, () => now);
    const catalog = new CardCatalog(db, () => now);
    const dispatch = createWorkerDispatch(db, study);
    const deckFolder = db.create({ kind: 'folder', title: 'R03记忆与留存' }).node;
    const customDeck = db.zones.createContainer('review', 'R03记忆牌组', null);
    await study.hierarchyChanged();

    // 构造有既有复习记忆的卡 -> 转 topic -> 完成 -> 转 cloze
    const card = db.create({ parentId: deckFolder.id, kind: 'cloze', title: '有记忆卡' }).node;
    db.save({ id: card.id, revision: card.revision, content: '记忆题', answer: '记忆答' });
    study.register(card.id, customDeck);
    study.setEnabled(card.id, true);
    const revSnap = study.start(null, 'cards');
    const revFocus = revSnap.item?.id === card.id ? revSnap : study.focus(card.id, 'cards');
    study.grade({
      sessionId: revFocus.sessionId,
      token: revFocus.item.token,
      revision: revFocus.item.revision,
      rating: 3,
    });
    study.stop('cards');
    const learnedStateBefore = db.query('SELECT state, stage FROM review_cards WHERE node_id=?').get(card.id);
    assert.ok(JSON.parse(learnedStateBefore.state).lastReviewAt != null);

    study.changeKind(card.id, 'topic');
    study.setPriority(card.id, 8);
    const rs = study.startDeck(deckFolder.id, 'reading');
    const foc = rs.item?.id === card.id ? rs : study.focus(card.id, 'reading');
    study.grade({
      sessionId: foc.sessionId,
      token: foc.item.token,
      revision: foc.item.revision,
      action: 'dismiss',
    });
    study.stop('reading');
    study.changeKind(card.id, 'cloze');
    const latest = db.getNode(card.id);
    db.save({ id: latest.id, revision: latest.revision, content: '记忆题', answer: '记忆答' });
    study.invalidate();

    // 取消不改变状态（基线确认）
    assert.equal(study.nodeState(card.id).dismissed, true);
    assert.equal(study.nodeState(card.id).reviewEnabled, false);

    // 保留记忆加入复习
    const preserveChange = dispatch('setStudyEnabled', { id: card.id, enabled: true, memoryMode: 'preserve' });
    assert.equal(study.nodeState(card.id).reviewEnabled, true);
    assert.equal(study.nodeState(card.id).dismissed, false);
    assert.equal(
      db.query('SELECT state FROM review_cards WHERE node_id=?').get(card.id).state,
      learnedStateBefore.state,
      'preserve 模式应保留既有记忆',
    );
    assert.equal(
      db.query('SELECT review_deck_id FROM review_cards WHERE node_id=?').get(card.id).review_deck_id,
      customDeck,
    );

    // 撤销恢复已完成状态，再测试 new（重置记忆）模式
    dispatch('restoreStudyEnabledBatch', { changes: [preserveChange] });
    assert.equal(study.nodeState(card.id).dismissed, true);
    assert.equal(study.nodeState(card.id).reviewEnabled, false);

    const newChange = dispatch('setStudyEnabled', { id: card.id, enabled: true, memoryMode: 'new' });
    assert.equal(study.nodeState(card.id).reviewEnabled, true);
    assert.equal(study.nodeState(card.id).dismissed, false);
    assert.equal(db.query('SELECT stage FROM review_cards WHERE node_id=?').get(card.id).stage, 0, 'new 模式应重置为新卡');
    assert.equal(
      db.query('SELECT review_deck_id FROM review_cards WHERE node_id=?').get(card.id).review_deck_id,
      customDeck,
    );
    dispatch('restoreStudyEnabledBatch', { changes: [newChange] });
    assert.equal(study.nodeState(card.id).dismissed, true);

    // 留存判断期间的操作限制
    study.setHold(card.id, true);
    assert.equal(study.nodeState(card.id).hold, true);
    assert.throws(
      () => dispatch('setStudyEnabled', { id: card.id, enabled: true }),
      /留存/,
      '留存判断期间不得通过 setStudyEnabled 加入复习',
    );
    assert.throws(
      () => dispatch('setStudyEnabledBatch', { ids: [card.id], enabled: true }),
      /留存/,
      '留存判断期间不得通过 setStudyEnabledBatch 加入复习',
    );

    const holdRow = catalog.list({ query: '有记忆卡', kinds: [], statuses: [] }).items.find(r => r.id === card.id);
    assert.equal(holdRow.state, 'hold');
    withMockDom(['browser-enabled', 'browser-resume', 'browser-move', 'browser-export', 'browser-delete', 'browser-selection'], byId => {
      const titleEl = new MockElement('div', 'browser-title');
      highlightBrowserSelection({
        zone: 'main',
        folderId: null,
        selectedIds: new Set([card.id]),
        nodes: new Map([[card.id, holdRow]]),
        hasExportCards: false,
        pickOptions: null,
        total: 1,
        title: titleEl,
        element: id => byId.get(id),
        selectedCards: () => [holdRow],
        enabled: row => row.enabled,
        runAction: () => {},
        finishSelection: async () => {},
      });
      assert.equal(byId.get('browser-enabled').disabled, true, '留存判断期间浏览卡片加入复习按钮应禁用');
    });

    // 留存判断期间改型也不得泄漏回待办队列
    study.changeKind(card.id, 'topic');
    study.changeKind(card.id, 'cloze');
    assert.equal(study.nodeState(card.id).hold, true);
    assert.equal(study.nodeState(card.id).pushEnabled, false, '留存判断期间改型不得重新激活待办推送');
  } finally {
    env.cleanup();
  }
});
