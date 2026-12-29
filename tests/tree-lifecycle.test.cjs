const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { buildSync } = require('esbuild');

const scratch = mkdtempSync(join(tmpdir(), 'kn-tree-lifecycle-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));

const outfile = join(scratch, 'tree.cjs');
buildSync({
  stdin: {
    contents: [
      "export { DirectoryTree } from './trees/tree';",
      "export { reloadBrowser } from './browser/browser-reload';",
    ].join('\n'),
    resolveDir: join(__dirname, '../src/ui'),
  },
  platform: 'node',
  format: 'cjs',
  bundle: true,
  outfile,
});
const { DirectoryTree, reloadBrowser } = require(outfile);

function createFakeDom() {
  const docListeners = new Map();
  const bodyClasses = new Set();
  const observers = [];
  const frames = new Map();
  let nextFrame = 1;
  let elementFromPointTarget = null;

  function makeElement(tag = 'div') {
    const listeners = new Map();
    const classes = new Set();
    const children = [];
    const el = {
      tagName: tag.toUpperCase(),
      className: '',
      dataset: {},
      style: {},
      textContent: '',
      hidden: false,
      disabled: false,
      scrollTop: 0,
      scrollLeft: 0,
      scrollWidth: 600,
      clientWidth: 300,
      clientHeight: 280,
      parentElement: null,
      children,
      get firstChild() {
        return children[0] || null;
      },
      get nextSibling() {
        if (!this.parentElement) return null;
        const idx = this.parentElement.children.indexOf(this);
        return idx >= 0 ? this.parentElement.children[idx + 1] || null : null;
      },
      classList: {
        add: (...names) => names.forEach(n => classes.add(n)),
        remove: (...names) => names.forEach(n => classes.delete(n)),
        toggle: (name, force) => {
          const on = force === undefined ? !classes.has(name) : Boolean(force);
          if (on) classes.add(name);
          else classes.delete(name);
        },
        contains: name => classes.has(name),
      },
      setAttribute() {},
      removeAttribute() {},
      append(...nodes) {
        for (const node of nodes) {
          if (typeof node === 'string') continue;
          node.parentElement = el;
          children.push(node);
        }
      },
      insertBefore(node, ref) {
        const cur = children.indexOf(node);
        if (cur >= 0) children.splice(cur, 1);
        node.parentElement = el;
        const idx = ref ? children.indexOf(ref) : -1;
        if (idx >= 0) children.splice(idx, 0, node);
        else children.push(node);
      },
      remove() {
        if (!this.parentElement) return;
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
        this.parentElement = null;
      },
      contains(target) {
        let cur = target;
        while (cur) {
          if (cur === el) return true;
          cur = cur.parentElement;
        }
        return false;
      },
      closest(sel) {
        const cls = sel.startsWith('.') ? sel.slice(1).replace(/\[.*\]/, '') : null;
        let cur = el;
        while (cur) {
          if (cls && (cur.className.split(/\s+/).includes(cls) || cur.classList.contains(cls))) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelectorAll(sel) {
        const want = sel.split(',').map(s => s.trim().replace(/^\./, ''));
        const out = [];
        const walk = node => {
          for (const child of node.children) {
            if (want.some(w => child.classList.contains(w))) out.push(child);
            walk(child);
          }
        };
        walk(el);
        return out;
      },
      getBoundingClientRect() {
        return { left: 0, top: 0, right: 300, bottom: 28, width: 300, height: 28 };
      },
      addEventListener(type, fn, opts) {
        const list = listeners.get(type) || [];
        list.push(fn);
        listeners.set(type, list);
        if (opts && opts.signal) {
          opts.signal.addEventListener('abort', () => {
            const arr = listeners.get(type);
            if (!arr) return;
            const i = arr.indexOf(fn);
            if (i >= 0) arr.splice(i, 1);
          });
        }
      },
      dispatch(type, event) {
        for (const fn of [...(listeners.get(type) || [])]) fn(event);
      },
      replaceChildren(...nodes) {
        for (const c of children) c.parentElement = null;
        children.length = 0;
        this.append(...nodes);
      },
    };
    return el;
  }

  const document = {
    body: {
      classList: {
        add: n => bodyClasses.add(n),
        remove: n => bodyClasses.delete(n),
        contains: n => bodyClasses.has(n),
      },
    },
    createElement: tag => makeElement(tag),
    elementFromPoint: () => elementFromPointTarget,
    addEventListener(type, fn, opts) {
      const list = docListeners.get(type) || [];
      list.push(fn);
      docListeners.set(type, list);
      if (opts && opts.signal) {
        opts.signal.addEventListener('abort', () => {
          const arr = docListeners.get(type);
          if (!arr) return;
          const i = arr.indexOf(fn);
          if (i >= 0) arr.splice(i, 1);
        });
      }
    },
    dispatch(type, event) {
      for (const fn of [...(docListeners.get(type) || [])]) fn(event);
    },
  };

  class ResizeObserver {
    constructor(cb) {
      this.cb = cb;
      this.disconnected = false;
      observers.push(this);
    }
    observe() {}
    disconnect() {
      this.disconnected = true;
    }
  }

  const requestAnimationFrame = cb => {
    const id = nextFrame++;
    frames.set(id, cb);
    return id;
  };
  const cancelAnimationFrame = id => {
    frames.delete(id);
  };

  return {
    document,
    ResizeObserver,
    requestAnimationFrame,
    cancelAnimationFrame,
    makeElement,
    docListeners,
    bodyClasses,
    observers,
    frames,
    setElementFromPoint: el => {
      elementFromPointTarget = el;
    },
  };
}

function withFakeDom(fn) {
  return async () => {
    const dom = createFakeDom();
    const prev = {
      document: global.document,
      ResizeObserver: global.ResizeObserver,
      requestAnimationFrame: global.requestAnimationFrame,
      cancelAnimationFrame: global.cancelAnimationFrame,
      window: global.window,
    };
    global.document = dom.document;
    global.ResizeObserver = dom.ResizeObserver;
    global.requestAnimationFrame = dom.requestAnimationFrame;
    global.cancelAnimationFrame = dom.cancelAnimationFrame;
    global.window = { reading: { request: async () => [] } };
    try {
      await fn(dom);
    } finally {
      global.document = prev.document;
      global.ResizeObserver = prev.ResizeObserver;
      global.requestAnimationFrame = prev.requestAnimationFrame;
      global.cancelAnimationFrame = prev.cancelAnimationFrame;
      global.window = prev.window;
    }
  };
}

const makeNode = (id, parentId, kind, title, position, hasChildren = false) => ({
  id,
  parentId,
  folderId: parentId,
  kind,
  title,
  position,
  hasChildren,
});

test(
  '03-02 DirectoryTree destroy 彻底释放 document 监听、ResizeObserver 与动画帧，重建后拖拽仅响应一次',
  withFakeDom(async dom => {
    const folder = makeNode('f1', null, 'folder', 'Folder', 0, true);
    const cardA = makeNode('c1', 'f1', 'topic', 'Card A', 0);
    const cardB = makeNode('c2', 'f1', 'topic', 'Card B', 1);
    const request = async (action, payload) => {
      if (action === 'children') {
        if (!payload.parentId) return { items: [folder], cursor: null };
        if (payload.parentId === 'f1') return { items: [cardA, cardB], cursor: null };
      }
      if (action === 'directoryPath') return payload.id === 'c1' ? [folder, cardA] : [folder, cardB];
      return [];
    };

    let moveCount = 0;
    const makeTree = () => {
      const host = dom.makeElement('div');
      const btn = dom.makeElement('button');
      const tree = new DirectoryTree(
        host,
        {
          select() {},
          context() {},
          move() {
            moveCount++;
          },
          moveAsParent() {},
          rename() {},
        },
        btn,
        { request },
      );
      return { host, tree };
    };

    const first = makeTree();
    await first.tree.initialize();
    await first.tree.reveal('c1');
    assert.equal(dom.docListeners.get('pointermove').length, 1);
    assert.equal(dom.observers.length, 1);
    assert.equal(dom.observers[0].disconnected, false);
    assert.ok(dom.frames.size > 0);

    // 销毁旧树：全部 document 监听、ResizeObserver、待执行 rAF 归零
    first.tree.destroy();
    assert.equal(dom.docListeners.get('pointermove').length, 0);
    assert.equal(dom.docListeners.get('pointerup').length, 0);
    assert.equal(dom.docListeners.get('pointercancel').length, 0);
    assert.equal(dom.observers[0].disconnected, true);
    assert.equal(dom.frames.size, 0);

    // 重建新树并拖拽一次：move 只触发一次，且外来 pointerId 不干扰、cancelDrag 可清理拖拽态
    const second = makeTree();
    await second.tree.initialize();
    await second.tree.reveal('c1');
    const rowA = second.host.children[1].children.find(el => el.dataset.id === 'c1');
    const rowB = second.host.children[1].children.find(el => el.dataset.id === 'c2');
    assert.ok(rowA && rowB);
    dom.setElementFromPoint(rowB);

    rowA.dispatch('pointerdown', { button: 0, isPrimary: true, pointerId: 7, clientX: 10, clientY: 10, target: rowA });
    // 外来 pointerId 移动/松开不得干扰
    dom.document.dispatch('pointermove', { pointerId: 99, clientX: 10, clientY: 40, preventDefault() {} });
    assert.equal(dom.bodyClasses.has('is-dragging-tree'), false);

    // 主 pointerId 触发拖拽后调用 cancelDrag 清理
    dom.document.dispatch('pointermove', { pointerId: 7, clientX: 10, clientY: 40, preventDefault() {} });
    assert.equal(dom.bodyClasses.has('is-dragging-tree'), true);
    second.tree.cancelDrag();
    assert.equal(dom.bodyClasses.has('is-dragging-tree'), false);
    dom.document.dispatch('pointerup', { pointerId: 7, clientX: 10, clientY: 40 });
    assert.equal(moveCount, 0);

    // 完整拖拽一次：仅响应 1 次
    rowA.dispatch('pointerdown', { button: 0, isPrimary: true, pointerId: 8, clientX: 10, clientY: 10, target: rowA });
    dom.document.dispatch('pointermove', { pointerId: 8, clientX: 10, clientY: 40, preventDefault() {} });
    dom.document.dispatch('pointerup', { pointerId: 8, clientX: 10, clientY: 40 });
    assert.equal(moveCount, 1);

    second.tree.destroy();
    assert.equal(dom.docListeners.get('pointermove').length, 0);
  }),
);

test(
  '03-02 迟到异步响应保护：旧 reveal / refresh / reloadBrowser 不得覆盖当前选中项与滚动位置',
  withFakeDom(async dom => {
    const folder = makeNode('f1', null, 'folder', 'Folder', 0, true);
    const cardA = makeNode('cA', 'f1', 'topic', 'Card A', 0);
    const cardB = makeNode('cB', 'f1', 'topic', 'Card B', 1);
    let releaseSlowPath;
    const slowPathGate = new Promise(resolve => {
      releaseSlowPath = resolve;
    });

    const request = async (action, payload) => {
      if (action === 'children') {
        if (!payload.parentId) return { items: [folder], cursor: null };
        if (payload.parentId === 'f1') return { items: [cardA, cardB], cursor: null };
      }
      if (action === 'directoryPath') {
        if (payload.id === 'cA') {
          await slowPathGate;
          return [folder, cardA];
        }
        return [folder, cardB];
      }
      return [];
    };

    const host = dom.makeElement('div');
    const tree = new DirectoryTree(
      host,
      { select() {}, context() {}, move() {}, moveAsParent() {}, rename() {} },
      dom.makeElement('button'),
      { request },
    );
    await tree.initialize();

    // 先触发慢 reveal(cA)，等待期间切到 reveal(cB)
    const slowReveal = tree.reveal('cA');
    await tree.reveal('cB');
    assert.equal(tree.selectedNode()?.id, 'cB');
    const savedScrollTop = host.scrollTop;

    // 释放迟到的 cA 路径响应：不得覆盖当前选中 cB 与滚动位置
    releaseSlowPath();
    await slowReveal;
    assert.equal(tree.selectedNode()?.id, 'cB');
    assert.equal(host.scrollTop, savedScrollTop);

    // 浏览树 reloadBrowser 期间被隐藏：迟到的 reveal 返回后不得覆盖 activeId 或触发 showInformation
    let releaseTreeReveal;
    let infoCalls = 0;
    global.window.reading.request = async () => [{ parentId: null, items: [cardA, cardB] }];
    const reloadHost = {
      visible: true,
      zone: 'main',
      pickOptions: null,
      sequence: 0,
      reviewTable: null,
      activeId: 'cB',
      selectedIds: new Set(['cB']),
      folderId: null,
      kinds: new Set(),
      statuses: new Set(),
      groups: new Map(),
      nodes: new Map(),
      parents: new Map(),
      total: 0,
      conflicts: new Map(),
      folderCounts: {},
      cardTree: {
        clearSelection() {},
        async reset() {},
        async expandAll() {},
        reveal: () =>
          new Promise(resolve => {
            releaseTreeReveal = resolve;
          }),
        selectNode() {
          throw Error('stale reload must not select after hide');
        },
        selectionIds: () => ['cA'],
      },
      element: () => ({ value: '' }),
      highlightFilters() {},
      highlight() {
        throw Error('stale reload must not highlight after hide');
      },
      async showInformation() {
        infoCalls++;
      },
      async beforeQuery() {},
    };

    const reloading = reloadBrowser(reloadHost, false, 'cA');
    await new Promise(resolve => setImmediate(resolve));
    reloadHost.visible = false;
    reloadHost.sequence++;
    releaseTreeReveal();
    await reloading;
    assert.equal(reloadHost.activeId, 'cB');
    assert.equal(infoCalls, 0);

    tree.destroy();
  }),
);
