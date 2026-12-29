// 依据 md/对齐/00-总则与术语.md 第 0.1 节第 9 项与 01-数据.md「取消 Anki 或 Markdown 导入」：
// 真实 renderBackup/renderTransfers 驱动 Markdown 导入按钮，只模拟 DOM、计时与 window.reading 桥接。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { setImmediate: tick } = require('node:timers/promises');
const esbuild = require(require.resolve('esbuild', { paths: [__dirname, process.cwd()] }));
const source = readFileSync(join(__dirname, '../src/features/backup/index.ts'), 'utf8');
const { code } = esbuild.transformSync(source, { loader: 'ts', format: 'cjs', target: 'es2022' });
const deferred = () => { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; };
class Element {
  constructor(tag) {
    Object.assign(this, { tag, children: [], className: '', textContent: '', hidden: false, disabled: false, type: '', attrs: {}, classes: new Set() });
    this.classList = { toggle: (name, force) => { const on = force === undefined ? !this.classes.has(name) : Boolean(force); on ? this.classes.add(name) : this.classes.delete(name); return on; } };
  }
  append(...nodes) { this.children.push(...nodes); }
  setAttribute(key, value) { this.attrs[key] = value; }
  all() { return [this, ...this.children.flatMap(child => typeof child === 'string' ? [] : child.all())]; }
}
const backupState = () => ({ config: { folder: '/backups', lastAt: 0, enabled: false, intervalHours: 0, keepLast: 0 }, status: { at: 0, path: '', error: '' } });
const report = { folders: 1, cards: 2, skippedCards: 0, media: 0, missingMedia: [] };
const t = (message, ...values) =>
  message.replace(/\{(\d+)\}/gu, (token, index) => (Number(index) < values.length ? String(values[Number(index)]) : token));

function setup(anki = false) {
  const state = { imports: [], cancels: [], requests: [] };
  let nextId = 0;
  const crypto = { randomUUID: () => `task-${++nextId}` };
  const reading = {
    backupStatus: async () => backupState(),
    request: async (action, payload) => {
      state.requests.push([action, payload]);
      const entry = { taskId: payload?.taskId, deferred: deferred() };
      state.imports.push(entry);
      return entry.deferred.promise;
    },
    onImportCommit: callback => {
      state.commit = callback;
      return () => { state.commit = undefined; };
    },
    cancelFileImport: taskId => {
      const entry = { taskId, deferred: deferred() };
      return state.cancels.push(entry), entry.deferred.promise;
    },
  };
  const document = { createElement: tag => new Element(tag) };
  const imports = {
    '../../core/i18n': { t },
    '../../ui/preference-hint': { preferenceHint: text => Object.assign(document.createElement('p'), { textContent: text }) },
    '../../core/errors': { errorText: error => (error instanceof Error ? error.message : String(error)) },
    './archives': { renderArchives: () => {} },
  };
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', 'document', 'window', 'crypto', code)(
    mod, mod.exports, id => { assert.ok(id in imports, `未预期的模块引用：${id}`); return imports[id]; },
    document, { reading }, crypto,
  );
  const markdown = document.createElement('div'), review = document.createElement('div');
  mod.exports.renderBackup(document.createElement('div'), {
    beforeSnapshotExport: async () => {}, hint: () => {},
    transferPanels: { review, markdown },
  });
  const all = () => (anki ? review : markdown).all();
  const button = text => all().find(el => el.tag === 'button' && el.textContent === text);
  const status = () => all().find(el => el.attrs.role === 'status');
  const start = () => button('导入 Markdown 文件夹到体系区…').onclick();
  return { state, button, status, start };
}

test('取消受理后等待本批导入回滚完成才显示已取消', async () => {
  const h = setup(); await tick();
  const importBtn = h.button('导入 Markdown 文件夹到体系区…'); const cancelBtn = h.button('取消导入');
  assert.ok(importBtn && cancelBtn);
  assert.equal(cancelBtn.hidden, true, '未导入时隐藏取消按钮');
  h.start();
  assert.equal(h.state.imports.length, 1); const taskId = h.state.imports[0].taskId; assert.equal(taskId, 'task-1');
  assert.equal(cancelBtn.hidden, false); assert.equal(cancelBtn.disabled, false);
  assert.match(h.status().textContent, /取消将回滚本批卡片/);
  const cancelClick = cancelBtn.onclick();
  assert.equal(h.state.cancels.length, 1); assert.equal(h.state.cancels[0].taskId, taskId, '取消须携带当前任务号');
  assert.equal(cancelBtn.disabled, true, '点击后立即禁用，避免重复请求');
  h.state.cancels[0].deferred.resolve(true); await cancelClick;
  assert.equal(h.status().textContent, '正在取消，等待本批导入回滚…');
  assert.notEqual(h.status().textContent, '已取消', '受理后、停止前不得显示已取消');
  assert.equal(cancelBtn.hidden, false); assert.equal(cancelBtn.disabled, true);
  h.state.imports[0].deferred.resolve({ cancelled: true }); await tick();
  assert.equal(h.status().textContent, '已取消');
  assert.equal(cancelBtn.hidden, true); assert.equal(cancelBtn.onclick, null);
  assert.equal(importBtn.disabled, false, '完成后恢复导入入口');
});

test('提交抢先时拒绝取消并显示实际完成结果，晚回执不覆盖', async () => {
  const h = setup(); await tick();
  const importBtn = h.button('导入 Markdown 文件夹到体系区…'); const cancelBtn = h.button('取消导入');
  h.start();
  const cancelClick = cancelBtn.onclick();
  h.state.cancels[0].deferred.resolve(false); await cancelClick;
  assert.equal(h.status().textContent, '正在提交本批导入，无法取消。');
  assert.equal(cancelBtn.disabled, true); assert.equal(cancelBtn.hidden, false);
  h.state.imports[0].deferred.resolve(report); await tick();
  assert.match(h.status().textContent, /Markdown 导入完成：新增 2 张提取卡、1 个体系文件夹、0 个附件/);
  assert.equal(cancelBtn.hidden, true); assert.equal(cancelBtn.onclick, null);
  assert.equal(importBtn.disabled, false);
  // 另一批：导入请求先完成，再返回的取消受理不得覆盖成功结果。
  h.start();
  const secondCancel = cancelBtn.onclick(); assert.equal(h.state.cancels.length, 2);
  h.state.imports[1].deferred.resolve(report); await tick();
  h.state.cancels[1].deferred.resolve(true); await secondCancel; await tick();
  assert.match(h.status().textContent, /Markdown 导入完成：新增 2 张提取卡/);
  assert.equal(cancelBtn.hidden, true); assert.equal(cancelBtn.onclick, null);
});

test('重复点击取消只发送一次请求，受理前后均不重复', async () => {
  const h = setup(); await tick();
  h.start();
  const cancelBtn = h.button('取消导入'); const first = cancelBtn.onclick();
  assert.equal(h.state.cancels.length, 1);
  cancelBtn.onclick(); assert.equal(h.state.cancels.length, 1, '等待受理期间重复点击不得再次请求');
  h.state.cancels[0].deferred.resolve(true); await first;
  cancelBtn.onclick(); assert.equal(h.state.cancels.length, 1, '受理后等待回滚期间重复点击不得再次请求');
  assert.equal(h.status().textContent, '正在取消，等待本批导入回滚…');
});

for (const [button, action] of [
  ['导入 Anki 文件（.apkg / .colpkg）…', 'importAnkiPackage'],
  ['导入 Anki 配置目录…', 'importAnkiDirectory'],
  ['导入或补导 Anki…', 'importAnkiBundle'],
]) test(`${action} 取消与提交互斥，成功后释放监听`, async () => {
  const h = setup(true);
  h.button(button).onclick();
  h.button(button).onclick();
  assert.equal(h.state.requests.length, 1);
  assert.equal(h.state.requests[0][0], action);
  assert.match(h.status().textContent, /附件及复习记录/);
  h.state.commit('another');
  const cancel = h.button('取消导入');
  assert.equal(cancel.disabled, false);
  h.state.commit(h.state.imports[0].taskId);
  assert.equal(cancel.disabled, true);
  await cancel.onclick();
  assert.equal(h.state.cancels.length, 0);
  h.state.imports[0].deferred.resolve({ ...report, decks: 1, history: 4 });
  await tick();
  assert.match(h.status().textContent, /4 条复习记录/);
  assert.equal(h.state.commit, undefined);
});
