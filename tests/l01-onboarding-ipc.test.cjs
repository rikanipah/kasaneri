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
  const handlers = new Map(), validated = [];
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
    './startup-library': {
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
  return { win, send, result, validated, answer: files => choose({ filePaths: files }) };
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
