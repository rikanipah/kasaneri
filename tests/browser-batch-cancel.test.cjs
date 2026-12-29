// 依据 md/对齐/00-总则与术语.md 第 0.1 节第 9 项与 02-待办.md「重置卡片待办数据」：
// 卡片浏览器批量重置与批量删除执行中可取消；取消受理后须等任务整批回滚完成才提示已取消，
// 且不得写入撤销、刷新列表或清理草稿。真实 createAppBrowser 与浏览器底栏，仅模拟请求与桥接。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ui, mock } = require('./browser-shell.cjs');

const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function setup(t, cancelResult = true) {
  const { bindBrowserFooter, mountBrowserShell, createAppBrowser } = await ui();
  const { el } = mock(t);
  const shell = {};
  mountBrowserShell(shell);
  assert.match(shell.innerHTML, /id="browser-cancel-batch"/, '浏览器底栏须提供批量取消入口');
  assert.match(shell.innerHTML, /id="browser-batch-status"/, '浏览器底栏须提供批量状态提示');

  const ids = ['a', 'b'];
  const state = {
    messages: [],
    undo: null,
    reloads: 0,
    saves: 0,
    asks: 0,
    forgotten: [],
    emptied: [],
    confirmCalls: 0,
    rememberCalls: 0,
    cancelCalls: 0,
    cancelResult,
    resetRequests: [],
    retentionRequests: [],
    removeRequests: [],
    trashRequests: [],
    refreshes: { counts: 0, anchors: 0, relations: 0, tree: 0, openBranches: 0, browser: 0 },
  };
  const resetTask = deferred();
  const removeTask = deferred();
  const retentionTask = deferred();

  const priorWindow = globalThis.window;
  globalThis.window = {
    reading: {
      cancelBrowserBatch() {
        state.cancelCalls++;
        return Promise.resolve(state.cancelResult);
      },
    },
  };
  t.after(() => {
    if (priorWindow === undefined) delete globalThis.window;
    else globalThis.window = priorWindow;
  });

  let queued;
  const noop = async () => {};
  const request = async (action, payload) => {
    if (action === 'removalRoots')
      return { selected: ids.length, roots: ids.map(id => ({ id, parentId: null, hasChildren: false })) };
    if (action === 'get') return null;
    throw Error('unexpected request ' + action + ' ' + JSON.stringify(payload));
  };
  const studyRequest = async (action, payload) => {
    if (action === 'setRetentionBatch') {
      state.retentionRequests.push(payload);
      return retentionTask.promise;
    }
    if (action === 'resetTodoMemory' || action === 'setStudyEnabledBatch') {
      state.resetRequests.push(payload);
      return resetTask.promise;
    }
    throw Error('unexpected study request ' + action);
  };
  const trashRequest = async (action, payload) => {
    state.trashRequests.push([action, payload]);
    if (action === 'removeSelection') {
      state.removeRequests.push(payload);
      return removeTask.promise;
    }
    throw Error('unexpected trash request ' + action);
  };

  const browser = createAppBrowser({
    flags: { browserZone: 'main', soloBrowser: false },
    services: {
      el,
      request,
      studyRequest,
      trashRequest,
      enqueue: fn => (queued = Promise.resolve().then(fn)),
      save: async () => {
        state.saves++;
      },
      message: text => state.messages.push(text),
      ask: async () => {
        state.asks++;
        return true;
      },
      recordUndo: entry => {
        state.undo = entry;
      },
    },
    views: {
      workspaceEditor: { forgetDraft: id => state.forgotten.push(id), current: null },
      tree: {
        refresh: async () => {
          state.refreshes.tree++;
        },
        refreshOpenBranches: async () => {
          state.refreshes.openBranches++;
        },
      },
      session: {},
      memoryTreeHost: el('memory-tree-host'),
      memoryTreeHome: null,
      showRelations: noop,
    },
    menus: {
      movePickerDeps: {},
      contextMenuDeps: {
        services: {
          confirmTodoReset: async () => {
            state.confirmCalls++;
            return async () => {
              state.rememberCalls++;
            };
          },
        },
      },
      browserTrashContext: () => {},
    },
    actions: {
      moveGroup: noop,
      moveAsParent: () => {},
      open: noop,
      emptyWorkspace: text => state.emptied.push(text),
    },
    refresh: {
      anchors: async () => {
        state.refreshes.anchors++;
      },
      counts: async () => {
        state.refreshes.counts++;
      },
      relations: async () => {
        state.refreshes.relations++;
      },
      applyDirectory: () => {},
    },
  });
  browser.hasConflict = () => false;
  browser.visible = true;
  browser.currentZone = () => 'main';
  browser.refresh = () => {
    state.refreshes.browser++;
  };

  const selected = ids.map(id => ({
    id,
    kind: 'topic',
    deletedAt: null,
    hold: false,
    reviewEnabled: true,
    pushEnabled: true,
  }));
  el('browser-query').ownerDocument = { activeElement: null };
  bindBrowserFooter({
    element: el,
    selectedCards: () => selected,
    enabled: node => node.reviewEnabled,
    runAction: fn => {
      queued = Promise.resolve().then(fn);
    },
    setRetention: noop,
    setEnabled: noop,
    resetTodo: browser.actions.resetTodo,
    move: noop,
    remove: browser.actions.remove,
    zone: 'main',
    title: el('title'),
    reload: async () => {
      state.reloads++;
    },
    pickOptions: null,
    folderId: null,
    selectedIds: new Set(ids),
    nodes: new Map(selected.map(node => [node.id, node])),
  });

  const control = id => el('browser-' + id);
  return {
    state,
    ids,
    browser,
    control,
    resetTask,
    removeTask,
    retentionTask,
    wait: () => queued,
    startReset: async () => {
      control('reset-todo').onclick();
      await tick();
    },
    startRemove: async () => {
      control('delete').onclick();
      await tick();
    },
  };
}

test('批量重置执行中可取消，任务返回空数组后才提示已取消且无撤销或刷新', async t => {
  const h = await setup(t);
  const cancel = h.control('cancel-batch');
  const status = h.control('batch-status');
  await h.startReset();
  assert.equal(h.state.confirmCalls, 1);
  assert.equal(h.state.resetRequests.length, 1);
  assert.deepEqual(h.state.resetRequests[0].ids, h.ids);
  assert.equal(cancel.hidden, false, '执行中显示取消按钮');
  assert.equal(cancel.disabled, false, '执行中取消按钮可点');
  assert.equal(status.hidden, false);
  assert.equal(status.textContent, '取消将撤回本批全部修改。');

  const clicked = cancel.onclick();
  assert.equal(h.state.cancelCalls, 1);
  assert.equal(cancel.disabled, true, '点击取消后立即禁用，避免重复请求');
  cancel.onclick();
  assert.equal(h.state.cancelCalls, 1, '等待受理或回滚期间重复点击不得再次请求');
  await clicked;
  assert.equal(status.textContent, '正在取消，等待整批回滚…');
  assert.equal(h.state.messages.includes('已取消'), false, '任务停止前不得提示已取消');
  assert.equal(h.state.undo, null);

  h.resetTask.resolve([]);
  await h.wait();
  assert.equal(h.state.messages.filter(text => text === '已取消').length, 1);
  assert.equal(h.state.rememberCalls, 0);
  assert.equal(h.state.undo, null);
  assert.equal(h.state.reloads, 0);
  assert.deepEqual(h.state.refreshes, { counts: 0, anchors: 0, relations: 0, tree: 0, openBranches: 0, browser: 0 });
  assert.equal(cancel.hidden, true);
  assert.equal(status.hidden, true);
  assert.equal(cancel.onclick, null);
});

test('批量删除执行中可取消，任务返回空数组后才提示已取消且无撤销、刷新或清理草稿', async t => {
  const h = await setup(t);
  const cancel = h.control('cancel-batch');
  const status = h.control('batch-status');
  await h.startRemove();
  assert.equal(h.state.asks, 1);
  assert.equal(h.state.removeRequests.length, 1);
  assert.deepEqual(h.state.removeRequests[0].ids, h.ids);
  assert.equal(cancel.hidden, false);
  assert.equal(cancel.disabled, false);
  assert.equal(status.hidden, false);
  assert.equal(status.textContent, '取消将撤回本批全部修改。');

  const clicked = cancel.onclick();
  assert.equal(h.state.cancelCalls, 1);
  assert.equal(cancel.disabled, true);
  await clicked;
  assert.equal(status.textContent, '正在取消，等待整批回滚…');
  assert.equal(h.state.messages.includes('已取消'), false, '任务停止前不得提示已取消');
  assert.deepEqual(h.state.forgotten, []);

  h.removeTask.resolve([]);
  await h.wait();
  assert.equal(h.state.messages.filter(text => text === '已取消').length, 1);
  assert.equal(h.state.messages.some(text => text.includes('已删除')), false);
  assert.equal(h.state.undo, null);
  assert.deepEqual(h.state.forgotten, []);
  assert.deepEqual(h.state.emptied, []);
  assert.equal(h.state.reloads, 0);
  assert.deepEqual(h.state.refreshes, { counts: 0, anchors: 0, relations: 0, tree: 0, openBranches: 0, browser: 0 });
  assert.equal(cancel.hidden, true);
  assert.equal(status.hidden, true);
  assert.equal(cancel.onclick, null);
});

test('拒绝取消后批量任务继续完成，撤销、刷新与结果提示保持正常', async t => {
  const h = await setup(t, false);
  const cancel = h.control('cancel-batch');
  const status = h.control('batch-status');

  await h.startReset();
  const resetCancel = cancel.onclick();
  await resetCancel;
  assert.equal(status.textContent, '正在提交，无法取消。');
  assert.equal(h.state.messages.includes('已取消'), false);
  h.resetTask.resolve([{ id: 'a' }, { id: 'b' }]);
  await h.wait();
  assert.ok(h.state.undo, '正常完成仍记录批量撤销');
  assert.equal(h.state.rememberCalls, 1);
  assert.equal(h.state.reloads, 1);
  assert.equal(h.state.refreshes.counts, 1);
  assert.equal(h.state.messages.some(text => text.includes('已重置卡片待办数据')), true);
  assert.equal(h.state.messages.includes('已取消'), false);
  assert.equal(cancel.hidden, true);
  assert.equal(cancel.onclick, null);

  await h.startRemove();
  const removeCancel = cancel.onclick();
  await removeCancel;
  assert.equal(status.textContent, '正在提交，无法取消。');
  h.removeTask.resolve(['a', 'b']);
  await h.wait();
  assert.ok(h.state.undo, '正常删除仍记录撤销');
  assert.deepEqual(h.state.forgotten, ['a', 'b']);
  assert.equal(h.state.refreshes.counts, 2);
  assert.equal(h.state.refreshes.anchors, 1);
  assert.equal(h.state.refreshes.tree, 1);
  assert.equal(h.state.refreshes.relations, 1);
  assert.equal(h.state.refreshes.browser, 1);
  assert.equal(h.state.messages.some(text => text.includes('已删除 2 张卡片')), true);
  assert.equal(h.state.messages.includes('已取消'), false);
  assert.equal(cancel.hidden, true);
  assert.equal(status.hidden, true);
  assert.equal(cancel.onclick, null);
});

for (const cancel of [true, false]) test(`批量暂停空结果区分用户取消与无变更 ${cancel}`, async t => {
  const h = await setup(t);
  const pending = h.browser.actions.setEnabled(h.ids, false);
  await tick();
  assert.deepEqual(h.state.resetRequests, [{ ids: h.ids, enabled: false }]);
  if (cancel) await h.control('cancel-batch').onclick();
  h.resetTask.resolve([]);
  assert.equal(await pending, false);
  assert.equal(h.state.messages.includes('已取消'), cancel);
  assert.equal(h.state.refreshes.counts, 0);
  assert.equal(h.control('cancel-batch').hidden, true);
});

test('批量留存判断可取消：回滚完成后不记录撤销也不刷新', async t => {
  const h = await setup(t);
  const pending = h.browser.actions.setRetention(h.ids, true);
  await tick();
  assert.equal(h.state.retentionRequests.length, 1);
  assert.equal(h.state.retentionRequests[0].hold, true);
  assert.equal(h.control('cancel-batch').hidden, false);
  await h.control('cancel-batch').onclick();
  h.retentionTask.resolve('');
  await pending;
  assert.equal(h.state.messages.includes('已取消'), true);
  assert.equal(h.state.undo, null);
  assert.equal(h.state.refreshes.counts, 0);
  assert.equal(h.control('cancel-batch').hidden, true);
});
