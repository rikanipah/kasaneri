/** 留存判断后刷新待办树，并在会话内自动进入下一张或显示无待办文案。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { join, resolve } = require('node:path');

const target = {};
const { outputFiles } = require('esbuild').buildSync({
  stdin: {
    resolveDir: resolve(__dirname, '../src/ui/workspace'),
    contents: "export { toggleSessionCardHold } from './session-actions';\nexport { StudySession } from './session';\n",
    loader: 'ts',
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
});
new Function('require', 'module', 'exports', outputFiles[0].text)(require, target, target.exports);
const { toggleSessionCardHold, StudySession } = target.exports;

const NO_TODO = '当前没有可处理的待办卡片。';

/** 以真实 StudySession 装配模拟待办会话：A、B 两张待办卡，hold 后移出队列。 */
function makeSession({ cards, held = [], currentId }) {
  const state = {
    cards,
    held: new Set(held),
    hold: held.includes(cards[0].id),
    currentId: currentId ?? cards[0].id,
    events: [],
    calls: [],
    opened: [],
    emptyTexts: [],
    messages: [],
    refreshLater: [],
    patches: [],
    undo: [],
    counts: 0,
    badge: 0,
    queue: Promise.resolve(),
  };
  const nextItem = () => {
    const card = state.cards.find(c => !state.held.has(c.id));
    return card ? { id: card.id, kind: 'reading', token: card.id + '-token', revision: 1 } : null;
  };
  const deps = {
    services: {
      request: async (action, payload) => {
        state.calls.push([action, payload]);
        state.events.push(action);
        if (action === 'nodeStudy') {
          const onHold = state.held.has(payload.id);
          return { hold: onHold, reviewEnabled: !onHold, pushEnabled: !onHold };
        }
        if (action === 'setCardHold') {
          if (payload.undoGroup === undefined) {
            state.undoGroup = 'undo-group-1';
            state.hold = payload.hold;
          }
          if (payload.hold) state.held.add(payload.id);
          else state.held.delete(payload.id);
          return state.undoGroup;
        }
        if (action === 'reviewRefresh') return { mode: 'reading', sessionId: 'session-1', item: nextItem() };
        throw new Error('unexpected action ' + action);
      },
      enqueue: fn => {
        state.queue = Promise.resolve().then(fn);
        return state.queue;
      },
      save: async () => {},
      open: async id => {
        state.opened.push(id);
        state.currentId = id;
      },
      refreshCounts: async () => {
        state.counts += 1;
      },
      refreshLater: async holdChanged => {
        state.events.push('refreshLater');
        state.refreshLater.push(holdChanged);
      },
      message: text => {
        state.messages.push(text);
      },
      recordUndo: entry => {
        state.undo.push(entry);
      },
      canUndo: () => state.undo.length > 0,
    },
    views: {
      browser: () => ({ visible: false, hide() {} }),
      tree: () => ({ update() {}, reveal() {}, setReviewDue() {} }),
      editors: () => null,
      current: () => ({ note: { id: state.currentId } }),
      emptyWorkspace: text => {
        state.emptyTexts.push(text);
      },
    },
    state: {
      settings: () => ({ showHardRating: false, showEasyRating: false }),
      highlights: () => ({}),
      opensReviewZone: true,
      pinnedReturnCard: () => null,
      clearPinnedReturnCard() {},
      patchCardFlags: (id, patch) => {
        state.patches.push([id, patch]);
      },
      clearCardFlags() {},
    },
    readingAndMode: {
      currentReadingPosition: () => 0,
      readingPosition: () => 0,
      editorMode: () => 'live',
      setEditorMode() {},
    },
    ui: {
      hideStudyMenu() {},
      applyCardBadge() {
        state.badge += 1;
      },
      onPresentationChange() {},
      scrollEditorTo() {},
      shortcutKey: () => '',
      shortcutTitle: label => label,
      flashCardNotice() {},
    },
  };
  const session = new StudySession(deps);
  session.study = { mode: 'reading', sessionId: 'session-1', item: nextItem() };
  session.applyPresentation = () => {};
  session.renderControls = () => {};
  const settle = async () => {
    await state.queue;
    await new Promise(r => setImmediate(r));
    await state.queue;
  };
  return { session, state, settle };
}

test('留存判断后刷新待办树并自动进入下一张，撤销后再次刷新并回到原卡', async () => {
  const { session, state, settle } = makeSession({ cards: [{ id: 'card-A' }, { id: 'card-B' }] });

  session.toggleRetentionHold();
  await settle();

  const holdCall = state.calls.find(([action]) => action === 'setCardHold');
  assert.deepEqual(holdCall[1], { id: 'card-A', hold: true });
  assert.deepEqual(state.refreshLater, [true], '加入留存判断后必须刷新待办树');
  assert.ok(
    state.events.indexOf('refreshLater') > state.events.indexOf('setCardHold'),
    '待办树刷新应在 setCardHold 之后',
  );
  assert.equal(state.held.has('card-A'), true);
  assert.deepEqual(state.opened, ['card-B'], '当前卡加入留存后自动打开下一张待办');
  assert.deepEqual(state.emptyTexts, [], '仍有下一张时不显示无待办文案');
  assert.match(state.messages.at(-1), /已加入留存判断/);
  assert.equal(session.study.item.id, 'card-B');

  // 撤销加入留存：恢复原卡并再次刷新待办树
  assert.equal(state.undo.length, 1);
  let applied = 0;
  await state.undo[0].run(() => applied++);
  assert.equal(applied, 1);
  const undoCall = state.calls.filter(([action]) => action === 'setCardHold').at(-1);
  assert.deepEqual(undoCall[1], { id: 'card-A', hold: false, undoGroup: 'undo-group-1' });
  assert.deepEqual(state.refreshLater, [true, true], '撤销分支也必须刷新待办树');
  assert.deepEqual(state.opened, ['card-B', 'card-A'], '撤销后回到原卡');
  assert.equal(state.held.has('card-A'), false);
  assert.match(state.messages.at(-1), /已取消留存判断|已撤销/);
});

test('最后一张待办加入留存判断后刷新待办树并显示无待办文案', async () => {
  const { session, state, settle } = makeSession({ cards: [{ id: 'card-only' }] });

  session.toggleRetentionHold();
  await settle();

  assert.deepEqual(state.refreshLater, [true], '最后一张留存后也要刷新待办树');
  assert.equal(state.held.has('card-only'), true);
  assert.equal(state.opened.length, 0, '没有下一张时不打开新卡');
  assert.deepEqual(state.emptyTexts, [NO_TODO], '无待办时显示无待办文案');
  assert.equal(session.study.item, null);
  assert.equal(state.calls.find(([action]) => action === 'reviewRefresh') !== undefined, true);
});

test('取消留存判断同样刷新待办树且不跳转当前会话卡', async () => {
  const { session, state, settle } = makeSession({
    cards: [{ id: 'card-held' }, { id: 'card-next' }],
    held: ['card-held'],
    currentId: 'card-held',
  });
  // 当前打开的是已留存卡，取消其留存判断
  session.study = null;
  state.currentId = 'card-held';

  session.toggleRetentionHold();
  await settle();

  const holdCall = state.calls.find(([action]) => action === 'setCardHold');
  assert.deepEqual(holdCall[1], { id: 'card-held', hold: false });
  assert.deepEqual(state.refreshLater, [true], '取消留存后待办树也要刷新');
  assert.deepEqual(state.opened, [], '取消留存不切换当前会话卡');
  assert.equal(state.held.has('card-held'), false);
});

test('session-actions 在未提供 refreshLater 的旧调用方下仍可完成留存切换', async () => {
  let task, undo;
  const noop = () => {};
  const messages = [];
  toggleSessionCardHold({
    study: null,
    busy: false,
    editing: false,
    deps: {
      views: { current: () => ({ note: { id: 'card-x' } }) },
      ui: { hideStudyMenu: noop, applyCardBadge: noop },
      services: {
        enqueue: fn => {
          task = fn();
        },
        recordUndo: entry => {
          undo = entry;
        },
        save: noop,
        message: text => messages.push(text),
        refreshCounts: noop,
      },
      state: { patchCardFlags: noop },
    },
    studyRequest: async (method, body) => {
      if (method === 'nodeStudy') return { hold: false };
      assert.equal(method, 'setCardHold');
      assert.equal(body.id, 'card-x');
      if (body.undoGroup === undefined) assert.equal(body.hold, true);
      else assert.deepEqual(body, { id: 'card-x', hold: false, undoGroup: 'undo-group-x' });
      return 'undo-group-x';
    },
  });
  await task;
  assert.ok(undo);
  await undo.run(noop);
  assert.match(messages[0], /已加入留存判断/);
});
