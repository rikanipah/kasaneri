// 依据 md/对齐/00-总则与术语.md 第 0.1 节第 9 项与 01-数据.md「取消整库备份」：
// 真实 renderBackup 驱动取消按钮，只模拟 DOM、计时与 window.reading 桥接。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { setImmediate: tick } = require('node:timers/promises');
const esbuild = require(require.resolve('esbuild', { paths: [__dirname, process.cwd()] }));

const source = readFileSync(join(__dirname, '../src/features/backup/index.ts'), 'utf8');
const { code } = esbuild.transformSync(source, { loader: 'ts', format: 'cjs', target: 'es2022' });

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class Element {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.className = '';
    this.textContent = '';
    this.hidden = false;
    this.disabled = false;
    this.type = '';
    this.title = '';
    this.attrs = {};
    this.classes = new Set();
    this.classList = {
      toggle: (name, force) => {
        const on = force === undefined ? !this.classes.has(name) : Boolean(force);
        if (on) this.classes.add(name);
        else this.classes.delete(name);
        return on;
      },
      add: name => this.classes.add(name),
      contains: name => this.classes.has(name),
    };
  }
  append(...nodes) {
    this.children.push(...nodes);
  }
  setAttribute(key, value) {
    this.attrs[key] = value;
    if (key === 'role') this.role = value;
  }
  all() {
    return [this, ...this.children.flatMap(child => child.all())];
  }
}

const backupState = (folder = '/backups') => ({
  config: { folder, lastAt: 0, enabled: false, intervalHours: 0, keepLast: 0 },
  status: { at: 0, path: '', error: '' },
});

function setup(t) {
  const state = {
    backupNow: [],
    backupCancel: [],
    phaseCallbacks: [],
    unsubscribed: 0,
    requests: [],
    hints: [],
    before: 0,
  };
  let nextId = 0;
  const crypto = { randomUUID: () => `task-${++nextId}` };
  const reading = {
    backupStatus: async () => backupState(),
    backupChooseFolder: async () => backupState(),
    request: async (action, payload) => {
      state.requests.push([action, payload]);
      return undefined;
    },
    backupNow(taskId) {
      const entry = { taskId, deferred: deferred() };
      state.backupNow.push(entry);
      return entry.deferred.promise;
    },
    backupCancel(taskId) {
      const entry = { taskId, deferred: deferred() };
      state.backupCancel.push(entry);
      return entry.deferred.promise;
    },
    onBackupPhase(callback) {
      state.phaseCallbacks.push(callback);
      return () => {
        state.unsubscribed++;
        const index = state.phaseCallbacks.indexOf(callback);
        if (index >= 0) state.phaseCallbacks.splice(index, 1);
      };
    },
  };
  const document = { createElement: tag => new Element(tag) };
  const window = { reading };
  const imports = {
    '../../core/i18n': {
      t: (message, ...values) =>
        values.length
          ? message.replace(/\{(\d+)\}/gu, (token, index) => {
              const position = Number(index);
              return position < values.length ? String(values[position]) : token;
            })
          : message,
    },
    '../../ui/preference-hint': {
      preferenceHint: text => {
        const paragraph = document.createElement('p');
        paragraph.className = 'preference-hint';
        paragraph.textContent = text;
        return paragraph;
      },
    },
    '../../core/errors': {
      errorText: error => (error instanceof Error ? error.message : String(error)),
    },
    './archives': {
      renderArchives: () => {
        throw new Error('本测试不应渲染存档面板');
      },
    },
  };
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', 'document', 'window', 'crypto', code)(
    mod,
    mod.exports,
    id => {
      assert.ok(id in imports, `未预期的模块引用：${id}`);
      return imports[id];
    },
    document,
    window,
    crypto,
  );
  const host = new Element('div');
  mod.exports.renderBackup(host, {
    beforeSnapshotExport: async () => {
      state.before++;
    },
    hint: text => state.hints.push(text),
  });
  const all = () => host.all();
  const button = text => all().find(el => el.tag === 'button' && el.textContent === text);
  const note = () => all().find(el => el.className === 'backup-status-banner');
  const emitPhase = (taskId, phase) => {
    for (const callback of [...state.phaseCallbacks]) callback(taskId, phase);
  };
  t.after(() => {
    assert.equal(state.phaseCallbacks.length, 0, '测试结束时不应残留阶段订阅');
  });
  return { state, button, note, emitPhase };
}

test('备份中按阶段启用取消，错任务号回执被忽略，完成后退订', async t => {
  const h = setup(t);
  await tick();
  const backupBtn = h.button('备份');
  const cancelBtn = h.button('取消备份');
  assert.ok(backupBtn, '应有备份按钮');
  assert.ok(cancelBtn, '应有取消备份按钮');
  assert.equal(cancelBtn.textContent, '取消备份');
  assert.equal(cancelBtn.hidden, true, '未备份时隐藏取消按钮');

  const click = backupBtn.onclick();
  await tick();
  assert.equal(h.state.backupNow.length, 1);
  const taskId = h.state.backupNow[0].taskId;
  assert.equal(taskId, 'task-1');
  assert.equal(h.state.phaseCallbacks.length, 1, '开始备份时订阅阶段回执');
  assert.equal(cancelBtn.hidden, false);
  assert.equal(cancelBtn.disabled, true, '阶段未明确前不可取消');
  assert.equal(h.note().textContent, '正在备份…');

  h.emitPhase('wrong-task', 'copy');
  assert.equal(cancelBtn.disabled, true, '错任务号的 copy 不得启用取消');
  assert.equal(h.note().textContent, '正在备份…');

  h.emitPhase(taskId, 'copy');
  assert.equal(cancelBtn.disabled, false, 'copy 阶段启用取消');
  assert.match(h.note().textContent, /取消将停止本次备份/);

  for (const phase of ['pack', 'publish', 'copy']) {
    h.emitPhase('wrong-task', phase);
    assert.equal(cancelBtn.disabled, false, `错任务号的 ${phase} 不得改变取消状态`);
    assert.match(h.note().textContent, /取消将停止本次备份/);
  }

  h.emitPhase(taskId, 'pack');
  assert.equal(cancelBtn.disabled, true, 'pack 阶段禁用取消');
  assert.match(h.note().textContent, /打包/);
  h.emitPhase('wrong-task', 'copy');
  assert.equal(cancelBtn.disabled, true, 'pack 后错任务号的 copy 不得重新启用取消');
  assert.match(h.note().textContent, /打包/);

  h.emitPhase(taskId, 'publish');
  assert.equal(cancelBtn.disabled, true, 'publish 阶段禁用取消');
  assert.match(h.note().textContent, /最终备份文件/);

  const ok = {
    ...backupState(),
    result: { ok: true, path: '/backups/ok.kn' },
  };
  h.state.backupNow[0].deferred.resolve(ok);
  await click;
  assert.equal(h.note().textContent, '已备份到：/backups/ok.kn');
  assert.equal(cancelBtn.hidden, true);
  assert.equal(cancelBtn.onclick, null);
  assert.equal(h.state.unsubscribed, 1);
  assert.equal(h.state.phaseCallbacks.length, 0);
  assert.equal(backupBtn.disabled, false, '完成后恢复备份入口');
});

test('取消响应后仍等待 backupNow 返回才显示已取消，拒绝取消时恢复按钮', async t => {
  const h = setup(t);
  await tick();
  const backupBtn = h.button('备份');
  const cancelBtn = h.button('取消备份');
  const click = backupBtn.onclick();
  await tick();
  const taskId = h.state.backupNow[0].taskId;
  h.emitPhase(taskId, 'copy');
  assert.equal(cancelBtn.disabled, false);

  const cancelClick = cancelBtn.onclick();
  assert.equal(h.state.backupCancel.length, 1);
  assert.equal(h.state.backupCancel[0].taskId, taskId, '取消须携带当前任务号');
  assert.equal(cancelBtn.disabled, true, '点击取消后立即禁用，避免重复请求');
  h.state.backupCancel[0].deferred.resolve(true);
  await cancelClick;
  assert.equal(h.note().textContent, '正在取消，等待临时文件清理完成…');
  assert.notEqual(h.note().textContent, '已取消', '取消受理后、任务停止前不得显示已取消');
  assert.equal(cancelBtn.hidden, false);
  assert.equal(cancelBtn.disabled, true);
  assert.equal(h.state.unsubscribed, 0, '等待停止期间仍保留阶段订阅');
  assert.equal(h.state.phaseCallbacks.length, 1);

  h.state.backupNow[0].deferred.resolve({
    ...backupState(),
    result: { ok: false, cancelled: true },
  });
  await click;
  assert.equal(h.note().textContent, '已取消');
  assert.equal(cancelBtn.hidden, true);
  assert.equal(cancelBtn.onclick, null);
  assert.equal(h.state.unsubscribed, 1);
  assert.equal(h.state.phaseCallbacks.length, 0);

  const click2 = backupBtn.onclick();
  await tick();
  const task2 = h.state.backupNow[1].taskId;
  assert.notEqual(task2, taskId);
  h.emitPhase(task2, 'copy');
  const cancelClick2 = cancelBtn.onclick();
  assert.equal(h.state.backupCancel.length, 2);
  assert.equal(h.state.backupCancel[1].taskId, task2);
  h.state.backupCancel[1].deferred.resolve(false);
  await cancelClick2;
  assert.equal(cancelBtn.disabled, false, '拒绝取消时恢复取消按钮');
  assert.equal(cancelBtn.hidden, false);
  assert.notEqual(h.note().textContent, '已取消');

  h.state.backupNow[1].deferred.resolve({
    ...backupState(),
    result: { ok: true, path: '/backups/retry.kn' },
  });
  await click2;
  assert.equal(h.note().textContent, '已备份到：/backups/retry.kn');
  assert.equal(cancelBtn.hidden, true);
  assert.equal(h.state.unsubscribed, 2);
  assert.equal(h.state.phaseCallbacks.length, 0);
});

test('完成后晚到的阶段回执不覆盖成功结果，退订立即生效', async t => {
  const h = setup(t);
  await tick();
  const backupBtn = h.button('备份');
  const cancelBtn = h.button('取消备份');
  const click = backupBtn.onclick();
  await tick();
  const taskId = h.state.backupNow[0].taskId;
  const late = h.state.phaseCallbacks[0];
  h.emitPhase(taskId, 'copy');
  const receipt = cancelBtn.onclick();

  h.state.backupNow[0].deferred.resolve({
    ...backupState(),
    result: { ok: true, path: '/backups/done.kn' },
  });
  await click;
  assert.equal(h.note().textContent, '已备份到：/backups/done.kn');
  assert.equal(h.state.unsubscribed, 1);
  assert.equal(h.state.phaseCallbacks.length, 0, '退订后不再保留阶段监听');

  h.emitPhase(taskId, 'pack');
  assert.equal(h.note().textContent, '已备份到：/backups/done.kn');
  late(taskId, 'copy');
  late(taskId, 'publish');
  h.state.backupCancel[0].deferred.resolve(false);
  await receipt;
  assert.equal(h.note().textContent, '已备份到：/backups/done.kn', '晚回执不得覆盖成功结果');
  assert.equal(cancelBtn.hidden, true);
  assert.equal(cancelBtn.disabled, true);
  assert.equal(backupBtn.disabled, false);
});
