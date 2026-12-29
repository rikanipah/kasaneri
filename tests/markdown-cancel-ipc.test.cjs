// 依据 md/对齐/00-总则与术语.md 第 0.1 节第 9 项与 01-数据.md「取消 Anki 或 Markdown 导入」：
// 打包真实 registerMainRequests，验证 Markdown 导入取消仅同发送方同任务号首次生效，
// 已提交不可取消，取消不广播成功，取消后可正常重试，选目录期间切库拒绝。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const esbuild = require(require.resolve('esbuild', { paths: [__dirname, process.cwd()] }));

const code = esbuild.buildSync({
  stdin: {
    resolveDir: process.cwd(),
    contents: "export {registerMainRequests} from './src/app/main-requests';",
  },
  bundle: true,
  format: 'cjs',
  platform: 'node',
  packages: 'external',
  write: false,
}).outputFiles[0].text;

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const report = {
  sourceKey: 'md-system:test',
  folders: 1,
  cards: 2,
  skippedCards: 0,
  media: 0,
  missingMedia: [],
};

function setup() {
  const compiled = { exports: {} };
  const handlers = new Map();
  const calls = [];
  const notified = [];
  const broadcasts = [];
  const owner = {};
  const other = {};
  let library = 'library-a';
  let pick = null;

  const event = { sender: owner };
  const otherEvent = { sender: other };
  const ipcMain = { handle: (name, fn) => handlers.set(name, fn) };
  const dialog = { showOpenDialog: async () => ({ filePaths: [] }) };
  new Function('module', 'exports', 'require', code)(compiled, compiled.exports, name =>
    name === 'electron' ? { ipcMain, dialog } : name === 'sharp' ? {} : require(name),
  );
  const noop = () => {};
  compiled.exports.registerMainRequests({
    paths: { libraryDir: () => library },
    actions: {
      allowed: new Set(),
      studyViewActions: new Set(),
      relationViewActions: new Set(),
      zoneViewActions: new Set(),
    },
    windows: {
      isOurWindow: sender => sender === owner || sender === other,
      windowOf: sender => (sender === owner ? owner : sender === other ? other : null),
      isWorkspaceWindow: () => true,
      allWindows: () => [],
      openCardWindow: noop,
      prepareSnapshotRestore: noop,
      openPickerWindow: () => undefined,
    },
    worker: {
      call: async (name, input) => {
        calls.push({ name, input });
        if (name !== 'importMarkdownToSystem') return {};
        return worker(input, calls.length);
      },
      waitForDatabase: async () => {},
      notifyLocalChange: action => notified.push(action),
      broadcastMain: (channel, ...args) => broadcasts.push([channel, ...args]),
      broadcastOthers: noop,
    },
    pickDirectory: async () => {
      assert.ok(pick, '未准备目录选择结果');
      return pick();
    },
  });

  let worker = async () => report;
  const importMarkdown = (payload, targetEvent = event) =>
    handlers.get('reading:request')(targetEvent, 'importMarkdownSystem', payload);
  const cancelMarkdown = (taskId, targetEvent = event) =>
    handlers.get('reading:cancel-import')(targetEvent, taskId);

  return {
    calls,
    notified,
    broadcasts,
    setLibrary: value => {
      library = value;
    },
    setPick: fn => {
      pick = fn;
    },
    setWorker: fn => {
      worker = fn;
    },
    importMarkdown,
    cancelMarkdown,
    event,
    otherEvent,
  };
}

test('Markdown 导入取消：同发送方同任务号首次生效，取消不广播成功，重试正常且提交后不可取消', async () => {
  const ctx = setup();
  const started = deferred();
  const release = deferred();
  let sawBuffer;
  ctx.setPick(() => '/tmp/markdown-src');
  ctx.setWorker(input => {
    assert.equal(input.sourcePath, '/tmp/markdown-src');
    assert.ok(input.cancelBuffer instanceof SharedArrayBuffer, '应传递 SharedArrayBuffer');
    sawBuffer = new Int32Array(input.cancelBuffer);
    assert.equal(sawBuffer.length, 1);
    assert.equal(Atomics.load(sawBuffer, 0), 0, '槽 0 初始应为运行');
    started.resolve();
    return release.promise;
  });

  const pending = ctx.importMarkdown({ taskId: 'md-1' });
  await started.promise;

  assert.equal(ctx.cancelMarkdown('other-task'), false);
  assert.equal(ctx.cancelMarkdown('md-1', ctx.otherEvent), false);
  assert.equal(Atomics.load(sawBuffer, 0), 0);
  assert.equal(ctx.cancelMarkdown('md-1'), true);
  assert.equal(Atomics.load(sawBuffer, 0), 1, '取消应从运行态切换为已取消');
  assert.equal(ctx.cancelMarkdown('md-1'), false, '同任务号再次取消应返回 false');

  release.resolve({ cancelled: true });
  assert.deepEqual(await pending, { cancelled: true });
  assert.deepEqual(ctx.notified, [], '取消后不得通知本地变更');
  assert.deepEqual(ctx.broadcasts, [], '取消后不得广播成功');
  assert.equal(ctx.calls.length, 1);

  // 重试：新建任务正常执行；worker 提交后槽 0=2，取消返回 false 且不改写提交状态。
  const retryStarted = deferred();
  const retryRelease = deferred();
  let retryBuffer;
  ctx.setWorker(input => {
    retryBuffer = new Int32Array(input.cancelBuffer);
    assert.equal(Atomics.load(retryBuffer, 0), 0, '重试应重新开始为运行态');
    Atomics.store(retryBuffer, 0, 2);
    retryStarted.resolve();
    return retryRelease.promise;
  });
  const retry = ctx.importMarkdown({ taskId: 'md-2' });
  await retryStarted.promise;
  assert.equal(ctx.cancelMarkdown('md-2'), false, '已提交阶段不可取消');
  assert.equal(Atomics.load(retryBuffer, 0), 2);
  retryRelease.resolve(report);
  assert.deepEqual(await retry, report);
  assert.deepEqual(ctx.notified, ['importMarkdownToSystem']);
  assert.deepEqual(ctx.broadcasts, [['reading:synced-content', true]]);
});

test('Markdown 导入选目录期间切换资料库应拒绝且不调用 worker', async () => {
  const ctx = setup();
  const picked = deferred();
  ctx.setPick(() => picked.promise);
  ctx.setWorker(() => {
    throw new Error('切库后不应调用 worker');
  });

  const pending = ctx.importMarkdown({ taskId: 'md-switch' });
  ctx.setLibrary('library-b');
  picked.resolve('/tmp/markdown-src');
  await assert.rejects(pending, /切换/);
  assert.equal(ctx.calls.length, 0);
  assert.deepEqual(ctx.notified, []);
  assert.deepEqual(ctx.broadcasts, []);
  assert.equal(ctx.cancelMarkdown('md-switch'), false);
});
