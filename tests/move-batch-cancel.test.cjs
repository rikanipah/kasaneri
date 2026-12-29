// 依据 md/对齐/00-总则与术语.md 第 0.1 节第 9 项：
// 批量移动在逐卡与提交前检查取消，取消时整批回滚并返回空结果；
// 浏览器批量移动复用 runBatch，取消空结果不记录撤销、不刷新列表。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Worker } = require('node:worker_threads');
const { build } = require('esbuild');
const { DatabaseClient, Repository, writeDirectoryMove } = require('../dist/storage-test.cjs');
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

test('批量移动在逐卡与提交前检查抛错时整批回滚，重试成功且无检查调用保持兼容', t => {
  const dir = mkdtempSync(join(tmpdir(), 'kn-move-batch-cancel-'));
  const repo = new Repository(join(dir, 'library'));
  t.after(() => {
    repo.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const source = repo.create({ kind: 'folder', title: '源文件夹' }).node;
  const dest = repo.create({ kind: 'folder', title: '目标文件夹' }).node;
  const ids = ['甲', '乙', '丙'].map(title => repo.create({ parentId: source.id, kind: 'topic', title }).node.id);
  const snapshot = () =>
    Object.fromEntries(
      ids.map(id => [id, repo.query('SELECT parent_id AS parentId,position FROM nodes WHERE id=?').get(id)]),
    );
  const baseline = snapshot();

  let checks = 0;
  assert.throws(
    () =>
      writeDirectoryMove(repo, 'moveCards', { ids, parentId: dest.id }, () => {
        checks++;
        if (checks === 2) throw Error('move-batch-cancel');
      }),
    /move-batch-cancel/,
  );
  assert.equal(checks, 2, '逐卡写入前检查，第二张卡前中止');
  assert.deepEqual(snapshot(), baseline, '逐卡中止后整批回滚');

  let commitChecks = 0;
  assert.throws(
    () =>
      writeDirectoryMove(repo, 'moveCards', { ids, parentId: dest.id }, committing => {
        if (committing === true) {
          commitChecks++;
          throw Error('move-commit-cancel');
        }
      }),
    /move-commit-cancel/,
  );
  assert.equal(commitChecks, 1, '提交前以 committing===true 检查');
  assert.deepEqual(snapshot(), baseline, '提交前中止后整批回滚');

  const result = writeDirectoryMove(repo, 'moveCards', { ids, parentId: dest.id });
  assert.equal(result.moved.length, 3, '无取消检查调用保持兼容');
  for (const id of ids) assert.equal(repo.getNode(id).folderId, dest.id);
});

test('Worker 批量移动取消返回空结果且不写库，重试提交后取消槽置为 2', async t => {
  const root = mkdtempSync(join(tmpdir(), 'kn-move-worker-cancel-'));
  const libraryDir = join(root, 'library');
  const trashDir = join(root, 'trash');
  const seed = new Repository(libraryDir, trashDir);
  const source = seed.create({ kind: 'folder', title: '源' }).node;
  const dest = seed.create({ kind: 'folder', title: '目标' }).node;
  const cards = ['甲', '乙'].map(title => seed.create({ parentId: source.id, kind: 'topic', title }).node);
  seed.close();
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

  const client = new DatabaseClient(
    new Worker(join(__dirname, '../dist/worker.cjs'), {
      workerData: { libraryDir, trashDir, locale: 'zh-CN' },
    }),
    () => {},
  );
  try {
    await client.ready;
    const cancelBuffer = new SharedArrayBuffer(4);
    const cancelFlag = new Int32Array(cancelBuffer);
    cancelFlag[0] = 1;
    const cancelled = await client.request('moveCards', {
      ids: cards.map(card => card.id),
      parentId: dest.id,
      cancelBuffer,
    });
    assert.deepEqual(cancelled, { moved: [], order: [], affectedParents: [] });
    assert.equal(cancelFlag[0], 1);

    const retryBuffer = new SharedArrayBuffer(4);
    const retryFlag = new Int32Array(retryBuffer);
    const moved = await client.request('moveCards', {
      ids: cards.map(card => card.id),
      parentId: dest.id,
      cancelBuffer: retryBuffer,
    });
    assert.equal(moved.moved.length, 2);
    assert.equal(retryFlag[0], 2, '提交阶段应把取消槽从 0 原子置为 2');
  } finally {
    await client.close();
  }
  const check = new Repository(libraryDir, trashDir);
  try {
    for (const card of cards) assert.equal(check.getNode(card.id).folderId, dest.id);
  } finally {
    check.close();
  }
});

test('浏览器批量移动复用 runBatch，取消空结果不撤销也不刷新', async t => {
  const { mountBrowserShell, createAppBrowser } = await ui();
  const { el } = mock(t);
  const shell = {};
  mountBrowserShell(shell);
  const state = { messages: [], undo: 0, refresh: 0, cancelCalls: 0, moveCalls: 0 };
  const task = deferred();
  const priorWindow = globalThis.window;
  globalThis.window = {
    reading: {
      cancelBrowserBatch() {
        state.cancelCalls++;
        return Promise.resolve(true);
      },
    },
  };
  t.after(() => {
    if (priorWindow === undefined) delete globalThis.window;
    else globalThis.window = priorWindow;
  });
  let queued;
  const noop = async () => {};
  const browser = createAppBrowser({
    flags: { browserZone: 'main', soloBrowser: false },
    services: {
      el,
      request: async () => null,
      studyRequest: async () => null,
      trashRequest: async () => null,
      enqueue: fn => (queued = Promise.resolve().then(fn)),
      save: noop,
      ask: async () => true,
      message: text => state.messages.push(text),
      recordUndo: () => {
        state.undo++;
      },
    },
    views: {
      workspaceEditor: { current: null, forgetDraft: noop },
      session: {},
      tree: { refresh: noop, refreshOpenBranches: noop },
      memoryTreeHost: el('memory-tree-host'),
      memoryTreeHome: null,
      showRelations: noop,
    },
    menus: { movePickerDeps: {}, contextMenuDeps: {}, browserTrashContext: noop },
    actions: {
      moveGroup: async () => {
        state.moveCalls++;
        await task.promise;
      },
      moveAsParent: () => {},
      open: noop,
      emptyWorkspace: () => {},
    },
    refresh: { anchors: noop, counts: noop, relations: noop, applyDirectory: () => {} },
  });
  browser.currentZone = () => 'main';
  browser.visible = true;
  browser.refresh = () => {
    state.refresh++;
  };

  browser.actions.moveTree([{ id: 'a' }], 'dest', undefined, false, false);
  await tick();
  assert.equal(state.moveCalls, 1);
  const cancel = el('browser-cancel-batch');
  const status = el('browser-batch-status');
  assert.equal(cancel.hidden, false, '批量移动执行中显示取消按钮');
  assert.equal(cancel.disabled, false);
  assert.equal(status.hidden, false);
  assert.equal(status.textContent, '取消将撤回本批全部修改。');

  const clicked = cancel.onclick();
  assert.equal(state.cancelCalls, 1);
  assert.equal(cancel.disabled, true);
  await clicked;
  assert.equal(status.textContent, '正在取消，等待整批回滚…');
  assert.equal(state.messages.includes('已取消'), false, '任务停止前不得提示已取消');

  task.resolve();
  await queued;
  assert.equal(state.messages.filter(text => text === '已取消').length, 1);
  assert.equal(state.undo, 0);
  assert.equal(state.refresh, 0);
  assert.equal(cancel.hidden, true);
  assert.equal(status.hidden, true);
  assert.equal(cancel.onclick, null);
});

test('节点操作批量移动收到取消空结果时不记录撤销、不刷新', async () => {
  const { outputFiles } = await build({
    bundle: true,
    platform: 'node',
    write: false,
    format: 'cjs',
    entryPoints: [join(__dirname, '../src/ui/workspace/node-operations.ts')],
  });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', outputFiles[0].text)(require, mod, mod.exports);
  const state = { undo: 0, refresh: 0, emit: 0, browserRefresh: 0, messages: [] };
  const noop = async () => {};
  const ops = mod.exports.createNodeOperations({
    services: {
      request: async () => null,
      directoryMove: async action => {
        assert.equal(action, 'moveCards');
        return { moved: [], order: [], affectedParents: [] };
      },
      trashRequest: async () => null,
      studyRequest: async () => null,
      enqueue: fn => Promise.resolve().then(fn),
      save: noop,
      open: noop,
      ask: async () => null,
      message: text => state.messages.push(text),
      recordUndo: () => {
        state.undo++;
      },
    },
    views: {
      session: {},
      tree: {
        nodes: new Map(),
        refresh: async () => {
          state.refresh++;
        },
        reveal: noop,
        selectMany: () => {},
      },
      browser: {
        visible: true,
        refresh: () => {
          state.browserRefresh++;
        },
      },
    },
    editor: {
      currentDraft: () => null,
      clearWorkspace: () => {},
      emptyWorkspace: () => {},
      forgetDraft: () => {},
      renderBreadcrumbs: noop,
    },
    state: { confirmDelete: () => false, activeFolderId: () => null, setActiveFolderId: () => {} },
    refresh: {
      emit: async () => {
        state.emit++;
      },
    },
  });
  await ops.moveGroup(['a'], 'dest');
  assert.equal(state.undo, 0);
  assert.equal(state.refresh, 0);
  assert.equal(state.emit, 0);
  assert.equal(state.browserRefresh, 0);
  assert.deepEqual(state.messages, []);
});
