// 真实引导 IPC，手动分开 close 与 closed 以覆盖关窗过程的乱序消息。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { transformSync } = require('esbuild');
const { code } = transformSync(readFileSync(join(__dirname, '../src/app/onboarding.ts'), 'utf8'), {
  loader: 'ts', format: 'cjs', target: 'es2022',
});

function fixture() {
  const handlers = new Map(), validated = [], inspected = [], inspectResults = new Map();
  let win, choose;
  class BrowserWindow extends EventEmitter {
    constructor() { super(); win = this; }
    webContents = {
      setWindowOpenHandler() {}, on() {},
      ipc: { handle: (name, fn) => handlers.set(name, fn) },
    };
    shown = 0;
    closes = 0;
    show() { this.shown++; }
    close() { this.closes++; }
    removeMenu() {}
    async loadFile() {}
  }
  const imports = {
    electron: { BrowserWindow, dialog: { showOpenDialog: () => new Promise(resolve => { choose = resolve; }) } },
    '../core/i18n': { getLocale: () => 'zh-CN', t: key => key },
    './window-host': { attachDefaultContextMenu() {} },
    './startup-library': {
      inspectLibraryDestination(value) {
        inspected.push(value);
        return inspectResults.get(value) ?? 'available';
      },
      validateLibraryChoice(value) {
        validated.push(value);
        if (!value) throw Error('invalid');
        return value;
      },
    },
  };
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', '__dirname', code)(
    mod, mod.exports, key => imports[key] ?? require(key), __dirname,
  );
  const result = mod.exports.showOnboarding('data', 'state');
  const send = (action, input) => handlers.get('onboarding:' + action)({}, input);
  return { win, send, result, validated, inspected, inspectResults, answer: files => choose({ filePaths: files }) };
}

for (const exit of ['cancel', 'close']) {
  test('引导 ' + exit + ' 后迟到提交、目录选择和就绪事件都无效', async () => {
    const f = fixture();
    const choosing = f.send('choose', 'create');
    if (exit === 'cancel') f.send('cancel');
    else f.win.emit('close');
    f.send('submit', { dataDir: 'late' });
    f.send('cancel');
    f.win.emit('ready-to-show');
    f.answer(['late']);
    assert.equal(await choosing, '');
    assert.equal(await f.send('choose', 'open'), '');
    assert.equal(f.win.shown, 0);
    assert.equal(f.win.closes, Number(exit === 'cancel'));
    assert.deepEqual(f.validated, []);
    f.win.emit('closed');
    assert.equal(await f.result, null);
  });
}

test('引导无效提交可重试，首个有效提交之后不重复校验或改写选择', async () => {
  const f = fixture(), first = { dataDir: 'first' };
  assert.throws(() => f.send('submit', null), /invalid/);
  assert.equal(f.win.closes, 0);
  f.send('submit', first);
  f.send('submit', { dataDir: 'second' });
  f.send('cancel');
  assert.deepEqual(f.validated, [null, first]);
  assert.equal(f.win.closes, 1);
  f.win.emit('close');
  f.win.emit('closed');
  assert.deepEqual(await f.result, first);
});

test('引导检查目录路径返回三态，关闭后不再检查', async () => {
  const f = fixture();
  f.inspectResults.set('/a/existing', 'existing');
  f.inspectResults.set('/a/occupied', 'occupied');
  assert.equal(f.send('inspect', '/a/existing'), 'existing');
  assert.equal(f.send('inspect', '/a/occupied'), 'occupied');
  assert.equal(f.send('inspect', '/a/free'), 'available');
  assert.deepEqual(f.inspected, ['/a/existing', '/a/occupied', '/a/free']);
  f.win.emit('close');
  assert.equal(f.send('inspect', '/a/after-close'), undefined);
  assert.deepEqual(f.inspected, ['/a/existing', '/a/occupied', '/a/free']);
  f.win.emit('closed');
  assert.equal(await f.result, null);

  const c = fixture();
  c.send('cancel');
  assert.equal(c.send('inspect', '/a/after-cancel'), undefined);
  assert.deepEqual(c.inspected, []);
  c.win.emit('closed');
  assert.equal(await c.result, null);
});

test('createAt 目标非可用时直接返回状态，不关闭不校验且可重试', async () => {
  const f = fixture();
  f.inspectResults.set('/a/existing', 'existing');
  f.inspectResults.set('/a/occupied', 'occupied');
  assert.equal(f.send('submit', { mode: 'createAt', path: '/a/existing', name: 'X' }), 'existing');
  assert.equal(f.send('submit', { mode: 'createAt', path: '/a/occupied', name: 'X' }), 'occupied');
  assert.equal(f.win.closes, 0);
  assert.deepEqual(f.validated, []);
  assert.deepEqual(f.inspected, ['/a/existing', '/a/occupied']);
  const ok = { mode: 'createAt', path: '/a/free', name: 'X' };
  f.send('submit', ok);
  assert.equal(f.win.closes, 1);
  assert.deepEqual(f.validated, [ok]);
  assert.deepEqual(f.inspected, ['/a/existing', '/a/occupied', '/a/free']);
  f.win.emit('closed');
  assert.deepEqual(await f.result, ok);
});

test('关闭竞态下 createAt 不检查不校验不关闭，迟到检查与提交无效', async () => {
  for (const exit of ['cancel', 'close']) {
    const f = fixture();
    f.inspectResults.set('/a/existing', 'existing');
    if (exit === 'cancel') f.send('cancel');
    else f.win.emit('close');
    assert.equal(f.send('inspect', '/a/existing'), undefined);
    assert.equal(f.send('submit', { mode: 'createAt', path: '/a/existing', name: 'X' }), undefined);
    assert.equal(f.send('submit', { mode: 'createAt', path: '/a/free', name: 'X' }), undefined);
    assert.deepEqual(f.inspected, []);
    assert.deepEqual(f.validated, []);
    assert.equal(f.win.closes, Number(exit === 'cancel'));
    f.win.emit('closed');
    assert.equal(await f.result, null);
  }
});

test('inspect 后窗口关闭，迟到 createAt 提交不采用已查状态', async () => {
  const f = fixture();
  f.inspectResults.set('/a/occupied', 'occupied');
  assert.equal(f.send('inspect', '/a/occupied'), 'occupied');
  f.win.emit('close');
  assert.equal(f.send('submit', { mode: 'createAt', path: '/a/occupied', name: 'X' }), undefined);
  assert.deepEqual(f.inspected, ['/a/occupied']);
  assert.deepEqual(f.validated, []);
  assert.equal(f.win.closes, 0);
  f.win.emit('closed');
  assert.equal(await f.result, null);
});
