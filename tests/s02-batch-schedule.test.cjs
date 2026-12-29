/** 使用实际冲突面板和中英文词典，模拟排程 IPC 逐项成功、失败与重新读取失败。 */
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const esbuild = require('esbuild');
const { getRustCore } = require('../dist/storage-test.cjs');
const callRustDomain = (op, args) => JSON.parse(getRustCore().domainCallJson(op, JSON.stringify(args)));

const src = file => join(__dirname, '..', 'src', file);
const i18n = { exports: {} };
const bundle = esbuild.buildSync({
  entryPoints: [src('core/i18n.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
});
new Function('module', bundle.outputFiles[0].text)(i18n);
const { t, setLocale, getLocale } = i18n.exports;
const { code } = esbuild.transformSync(readFileSync(src('features/sync/conflict-manager.ts'), 'utf8'), {
  loader: 'ts',
  format: 'cjs',
});

class Element {
  children = [];
  classList = { add() {}, remove() {} };
  constructor(tag) {
    this.tag = tag;
  }
  setAttribute(name, value) {
    this[name] = value;
  }
  append(...nodes) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes) {
    this.children = nodes;
  }
  find(predicate) {
    if (predicate(this)) return this;
    for (const child of this.children) {
      const result = child.find(predicate);
      if (result) return result;
    }
  }
}

function loadTs(file, deps) {
  const { code } = esbuild.transformSync(readFileSync(src(file), 'utf8'), { loader: 'ts', format: 'cjs' });
  const mod = { exports: {} };
  const document = { createElement: tag => new Element(tag) };
  new Function('module', 'exports', 'require', 'document', 'window', code)(mod, mod.exports, () => deps, document, {
    reading: {},
  });
  return mod.exports;
}

async function panel(reading) {
  const mod = { exports: {} },
    document = { createElement: tag => new Element(tag) };
  const deps = {
    t,
    callRustDomain,
    getLocale,
    errorText: e => e.message,
    preferenceHint: () => new Element('p'),
    clearRatingPanel: () => async () => {},
  };
  // 冲突面板已拆出结构分区与共享计数模块，按真实导出注入，其余依赖仍走最小桩。
  const counts = loadTs('core/sync-conflict-counts.ts', deps);
  const sections = loadTs('features/sync/conflict-sections.ts', { t, getLocale, ...counts });
  const modules = { './conflict-sections': sections, '../../core/sync-conflict-counts': counts };
  new Function('module', 'require', 'document', 'window', code)(
    mod,
    specifier => modules[specifier] ?? deps,
    document,
    { reading },
  );
  const manager = mod.exports.createConflictManager({ section: () => new Element('section') });
  await new Promise(setImmediate);
  return manager;
}

async function checkBatch(locale, choice, mode) {
  setLocale(locale);
  const label = t(choice === 'local' ? '全部采用本机排程' : '全部采用对端排程');
  const failure = t('卡片的排程已变化，旧冲突不能覆盖。');
  const count = n => t('已处理 {0} 项。', n);
  const pending = ['a', 'b'].map(nodeId => ({ kind: 'schedule', nodeId, file: nodeId + '.json', selectable: true }));
  const history = [],
    calls = [];
  const stop = mode === 'first' ? 0 : mode === 'success' ? 2 : 1;
  let failed = false,
    refreshFailed = false,
    retry = false;
  const { section: view } = await panel({
    async syncConflicts() {
      if (mode === 'refresh-error' && failed) {
        refreshFailed = true;
        throw Error('refresh-error');
      }
      return { items: pending.slice() };
    },
    async syncConflictHistory() {
      return { content: [], schedule: history.slice() };
    },
    async syncResolveConflict(file, direction) {
      calls.push([file, direction]);
      if (!retry && history.length === stop) {
        failed = true;
        throw Error(failure);
      }
      history.push(pending.shift());
    },
  });
  const click = async (expected, done) => {
    const button = view.find(el => el.tag === 'button' && el.textContent === label);
    assert.ok(button && !button.disabled);
    calls.length = 0;
    button.onclick();
    await new Promise(setImmediate);
    assert.deepEqual(
      calls,
      expected.map(id => [id + '.json', choice]),
    );
    const heading = view.find(el => el.tag === 'strong' && el.textContent.startsWith(t('排程冲突')));
    assert.equal(heading.textContent, t('排程冲突 · {0} 条', pending.length));
    const status = view.find(el => el.role === 'status').textContent;
    if (locale === 'en') assert.doesNotMatch(status + label + heading.textContent, /[\u3400-\u9fff]/);
    const feedback = [count(done)];
    if (done !== expected.length) {
      feedback.push(t('{0}失败：{1}', label, failure));
    }
    assert.equal(status, feedback.join(' '));
  };
  await click(stop === 0 ? ['a'] : ['a', 'b'], stop);
  assert.equal(refreshFailed, mode === 'refresh-error');
  if (failed) {
    // 重新读取恢复，按钮必须只提交上次未成功的项。
    failed = false;
    retry = true;
    await click(stop === 0 ? ['a', 'b'] : ['b'], 2 - stop);
  }
  assert.equal(pending.length, 0);
}

for (const locale of ['zh-CN', 'en']) {
  for (const choice of ['local', 'incoming']) {
    for (const mode of ['first', 'second', 'refresh-error', 'success']) {
      test('排程批量处理 ' + [locale, choice, mode].join(' '), () => checkBatch(locale, choice, mode));
    }
  }
}

test('处理期间的重复点击和迟到的旧列表不能恢复已归档项', async () => {
  setLocale('zh-CN');
  const items = ['a', 'b'].map(nodeId => ({ kind: 'schedule', nodeId, file: nodeId, selectable: nodeId === 'a' }));
  const calls = [];
  let reads = 0;
  let release;
  const manager = await panel({
    async syncConflicts() {
      if (++reads === 2) return new Promise(resolve => (release = resolve));
      return { items: items.slice(calls.length) };
    },
    async syncConflictHistory() {
      return { content: [], schedule: [] };
    },
    async syncResolveConflict(file) {
      calls.push(file);
    },
  });
  const stale = manager.refresh();
  const button = manager.section.find(el => el.textContent === '全部采用对端排程');
  button.onclick();
  button.onclick();
  await new Promise(setImmediate);
  release({ items });
  await stale;
  assert.deepEqual(calls, ['a']);
  assert.ok(manager.section.find(el => el.textContent === '排程冲突 · 1 条'));
  assert.ok(manager.section.find(el => el.textContent === '全部采用对端排程').disabled);
});
