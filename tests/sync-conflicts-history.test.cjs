// 隔离验证排程冲突历史：本机完整分页不截断、对端仅冲突操作并标注缺失完整历史、错误可重试。
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const outDir = mkdtempSync(join(tmpdir(), 'kn-conflict-history-'));
after(() => rmSync(outDir, { recursive: true, force: true }));

function bundle(entry, name) {
  const outfile = join(outDir, name);
  buildSync({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    outfile,
    logLevel: 'silent',
  });
  return require(outfile);
}

const history = bundle('src/ui/preferences/sync-conflicts-history.ts', 'history.cjs');
const compare = bundle('src/ui/preferences/sync-conflicts-compare.ts', 'compare.cjs');

class FakeText {
  constructor(text) {
    this.nodeType = 3;
    this.data = String(text);
  }
  get textContent() {
    return this.data;
  }
}

class FakeElement {
  constructor(tag) {
    this.nodeType = 1;
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentNode = null;
    this._className = '';
    this.isConnected = true;
    this.onclick = null;
    this.type = '';
    this.colSpan = 1;
  }
  get className() {
    return this._className;
  }
  set className(value) {
    this._className = String(value);
  }
  append(...nodes) {
    for (const node of nodes) {
      const child = typeof node === 'string' ? new FakeText(node) : node;
      child.parentNode = this;
      this.children.push(child);
    }
  }
  replaceChildren(...nodes) {
    this.children = [];
    this.append(...nodes);
  }
  get textContent() {
    return this.children.map(child => child.textContent).join('');
  }
  set textContent(value) {
    this.children = [];
    if (value !== '' && value != null) this.append(String(value));
  }
}

globalThis.document = {
  createElement: tag => new FakeElement(tag),
  createTextNode: text => new FakeText(text),
};

function walk(node, visit) {
  visit(node);
  if (node.children) for (const child of node.children) walk(child, visit);
}
function hasClass(node, cls) {
  return node.nodeType === 1 && node.className.split(/\s+/).includes(cls);
}
function byClass(root, cls) {
  const out = [];
  walk(root, node => {
    if (hasClass(node, cls)) out.push(node);
  });
  return out;
}
function byTag(root, tag) {
  const out = [];
  walk(root, node => {
    if (node.nodeType === 1 && node.tagName === tag.toUpperCase()) out.push(node);
  });
  return out;
}
const ticks = async (n = 6) => {
  for (let i = 0; i < n; i++) await new Promise(resolve => setTimeout(resolve, 0));
};

function makeRow(i, at) {
  return {
    id: 'r' + i,
    category: 'review',
    at,
    kind: 'review',
    rating: 3,
    type: 2,
    intervalDays: 2,
    stability: 2.5,
    difficulty: 5,
    seconds: null,
    undone: false,
  };
}

// 230 条：前 200 条早于分歧点，后 30 条位于分歧点之后。
function allRows() {
  const rows = [];
  for (let i = 0; i < 200; i++) rows.push(makeRow(i, 1000 + i));
  for (let i = 0; i < 30; i++) rows.push(makeRow(200 + i, 7000 + i));
  return rows;
}

function pagedRequest(rows, calls, failAt) {
  return async input => {
    calls.push({ ...input });
    if (failAt !== undefined && input.offset === failAt) throw Error('网络中断');
    return { history: rows.slice(input.offset, input.offset + 100), total: rows.length, offset: input.offset };
  };
}

const localOp = {
  id: 'op-local',
  kind: 'fsrs',
  reviewedAt: 5000,
  rating: 3,
  afterState: JSON.stringify({ state: 2, dueAt: 9000000, difficulty: 5 }),
};
const incomingOp = {
  id: 'op-incoming',
  kind: 'fsrs',
  reviewedAt: 6000,
  rating: 4,
  afterState: JSON.stringify({ state: 2, dueAt: 9500000, difficulty: 6 }),
};
function scheduleItem(overrides = {}) {
  return {
    kind: 'schedule',
    file: '2026-01-01T00-00-00-000Z_0123456789abcdef0123.json',
    nodeId: 'card-1',
    at: 6000,
    peer: '平板',
    selectable: true,
    detail: { local: localOp, incoming: incomingOp },
    ...overrides,
  };
}

test('loadLocalHistory 按 cardInfo 的 offset 契约取完全部页，不按 20 条截断', async () => {
  const calls = [];
  const result = await history.loadLocalHistory(pagedRequest(allRows(), calls), 'card-1', 'review');
  assert.deepEqual(
    calls.map(call => call.offset),
    [0, 100, 200],
  );
  assert.ok(calls.every(call => call.id === 'card-1' && call.category === 'review'));
  assert.equal(result.rows.length, 230);
  assert.equal(result.total, 230);
  assert.equal(result.complete, true);
  assert.equal(result.error, undefined);
  assert.equal(result.rows[229].id, 'r229');
});

test('loadLocalHistory 中途失败保留已取记录并报告错误', async () => {
  const calls = [];
  const result = await history.loadLocalHistory(pagedRequest(allRows(), calls, 100), 'card-1', 'review');
  assert.equal(result.rows.length, 100);
  assert.equal(result.total, 230);
  assert.equal(result.complete, false);
  assert.match(result.error, /网络中断/);
});

test('loadLocalHistory 遇到空页或未前进的分页不会死循环', async () => {
  let calls = 0;
  const empty = await history.loadLocalHistory(
    async () => {
      calls++;
      return { history: [], total: 230 };
    },
    'card-1',
    'todo',
  );
  assert.equal(calls, 1);
  assert.equal(empty.complete, false);
  assert.ok(empty.error);
  const stalled = await history.loadLocalHistory(
    async () => {
      calls++;
      return { history: 'broken', total: 230 };
    },
    'card-1',
    'todo',
  );
  assert.equal(stalled.complete, false);
  assert.ok(stalled.error);
});

test('assembleScheduleRows 左列保留本机全部记录，右列只有对端冲突操作', () => {
  const rows = allRows();
  rows.push({ ...makeRow(900, 9999), id: 'op-local' });
  rows.push({ ...makeRow(901, 9999), id: 'op-incoming' });
  const assembled = history.assembleScheduleRows({
    category: 'review',
    detail: { local: localOp, incoming: incomingOp },
    localHistory: rows,
  });
  assert.equal(assembled.left.length, 1 + 230);
  assert.equal(assembled.left[0].id, 'op-local');
  assert.equal(assembled.left.filter(row => row.diverged).length, 1 + 30);
  assert.ok(assembled.left.every(row => row.id !== 'op-incoming'));
  assert.equal(assembled.right.length, 1);
  assert.equal(assembled.right[0].id, 'op-incoming');
  assert.ok(assembled.right.every(row => !String(row.id).startsWith('r')));
});

test('renderScheduleCompare 展示本机完整历史，缺少对端接口时仅显示冲突操作并说明接口不可用', async () => {
  const calls = [];
  globalThis.window = { reading: { cardInfo: pagedRequest(allRows(), calls) } };
  const item = scheduleItem();
  assert.equal(compare.scheduleCategory(item), 'review');
  assert.equal(typeof compare.renderContentCompare, 'function');
  const wrap = compare.renderScheduleCompare(item, {});
  await ticks();
  assert.deepEqual(
    calls.map(call => call.offset),
    [0, 100, 200],
  );
  assert.ok(calls.every(call => call.id === 'card-1' && call.category === 'review'));
  const panes = byClass(wrap, 'sync-compare-pane');
  assert.equal(panes.length, 2);
  const leftRows = byTag(byTag(panes[0], 'tbody')[0], 'tr');
  const rightRows = byTag(byTag(panes[1], 'tbody')[0], 'tr');
  assert.equal(leftRows.length, 231);
  assert.equal(rightRows.length, 2);
  assert.ok(hasClass(leftRows[0], 'is-diverged') && hasClass(leftRows[0], 'is-local-diff'));
  assert.equal(leftRows.filter(row => hasClass(row, 'is-diverged')).length, 31);
  assert.ok(leftRows.slice(1).every(row => hasClass(row, 'is-local-diff') || row.textContent.includes('复习记录')));
  assert.ok(hasClass(rightRows[0], 'is-diverged') && hasClass(rightRows[0], 'is-remote-diff'));
  assert.ok(hasClass(rightRows[1], 'sync-history-note-row'));
  assert.match(rightRows[1].textContent, /对端当前学习历史接口不可用/);
  const rightText = panes[1].textContent;
  assert.doesNotMatch(rightText, /r229/);
  assert.match(byClass(wrap, 'sync-history-status')[0].textContent, /230 条已全部加载/);
  assert.match(byClass(wrap, 'sync-history-status')[1].textContent, /对端当前学习历史接口不可用/);
});

test('renderScheduleCompare 按需读取对端当前学习历史，只按冲突文件名分页并区分共同与分歧记录', async () => {
  const localCalls = [];
  const peerCalls = [];
  const local = allRows();
  // 对端当前历史：与本机相同的 r0..r199 为共同历史，r300..r304 为本机没有的对端记录。
  const peer = [
    ...allRows().slice(0, 200),
    ...Array.from({ length: 5 }, (_, i) => ({ ...makeRow(300 + i, 7100 + i), id: 'p' + i })),
  ];
  globalThis.window = {
    reading: {
      cardInfo: pagedRequest(local, localCalls),
      syncPeerCardHistory: async input => {
        peerCalls.push({ ...input });
        return { history: peer.slice(input.offset, input.offset + 100), total: peer.length };
      },
    },
  };
  const item = scheduleItem({ peerDeviceId: '00000000-0000-4000-8000-000000000001' });
  const wrap = compare.renderScheduleCompare(item, {});
  await ticks();
  assert.deepEqual(
    peerCalls.map(call => call.offset),
    [0, 100, 200],
  );
  assert.ok(peerCalls.every(call => call.file === item.file && Object.keys(call).length === 2));
  const panes = byClass(wrap, 'sync-compare-pane');
  const rightRows = byTag(byTag(panes[1], 'tbody')[0], 'tr');
  assert.equal(rightRows.length, 1 + 205);
  assert.ok(hasClass(rightRows[0], 'is-diverged') && hasClass(rightRows[0], 'is-remote-diff'));
  // 右列前 5 条为本机没有的对端记录（标红），其后 200 条共同历史不着色。
  assert.equal(rightRows.slice(1, 6).filter(row => hasClass(row, 'is-diverged')).length, 5);
  assert.ok(rightRows.slice(6).every(row => !hasClass(row, 'is-diverged')));
  assert.equal(byClass(wrap, 'sync-history-status')[1].textContent, '对端当前学习历史 205 条已全部加载。');
});

test('renderScheduleCompare 对端历史被拒时只显示对端冲突操作，不拿本机记录冒充并可重试', async () => {
  const calls = [];
  let denied = true;
  globalThis.window = {
    reading: {
      cardInfo: pagedRequest(allRows(), calls),
      syncPeerCardHistory: async input => {
        calls.push({ peer: input });
        if (denied) {
          denied = false;
          throw Error('本库未与对端共享或同步已暂停，不能获取对端当前学习历史。');
        }
        return { history: [], total: 0 };
      },
    },
  };
  const wrap = compare.renderScheduleCompare(scheduleItem(), {});
  await ticks();
  const panes = byClass(wrap, 'sync-compare-pane');
  const rightRows = byTag(byTag(panes[1], 'tbody')[0], 'tr');
  assert.equal(rightRows.length, 2);
  assert.match(rightRows[1].textContent, /对端当前学习历史未加载/);
  const status = byClass(wrap, 'sync-history-status')[1];
  assert.match(status.textContent, /本库未与对端共享或同步已暂停/);
  assert.doesNotMatch(panes[1].textContent, /r199/);
  const retry = byTag(status, 'button')[0];
  assert.ok(retry);
  retry.onclick();
  await ticks();
  assert.equal(byClass(wrap, 'sync-history-status')[1].textContent, '对端当前学习历史 0 条已全部加载。');
});

test('assembleScheduleRows 提供对端当前历史时按本机记录区分共同历史与对端分歧记录', () => {
  const local = allRows();
  const peer = [
    ...allRows().slice(0, 200),
    { ...makeRow(500, 7200), id: 'p-1' },
    { ...makeRow(501, 7300), id: 'p-2' },
  ];
  const assembled = history.assembleScheduleRows({
    category: 'review',
    detail: { local: localOp, incoming: incomingOp },
    localHistory: local,
    peerHistory: peer,
  });
  assert.equal(assembled.right.length, 1 + 202);
  assert.equal(assembled.right[0].id, 'op-incoming');
  assert.deepEqual(
    assembled.right.filter(row => row.diverged).map(row => row.id),
    ['op-incoming', 'p-1', 'p-2'],
  );
});

test('renderScheduleCompare 分页失败显示已加载记录并可重试补齐', async () => {
  const calls = [];
  let failOnce = true;
  globalThis.window = {
    reading: {
      cardInfo: async input => {
        calls.push(input.offset);
        if (failOnce && input.offset === 100) {
          failOnce = false;
          throw Error('网络中断');
        }
        const rows = allRows();
        return { history: rows.slice(input.offset, input.offset + 100), total: rows.length };
      },
    },
  };
  const wrap = compare.renderScheduleCompare(scheduleItem(), {});
  await ticks();
  const panes = byClass(wrap, 'sync-compare-pane');
  assert.equal(byTag(byTag(panes[0], 'tbody')[0], 'tr').length, 101);
  const status = byClass(wrap, 'sync-history-status')[0];
  assert.match(status.textContent, /加载中断/);
  const retry = byTag(status, 'button')[0];
  assert.ok(retry);
  retry.onclick();
  await ticks();
  assert.equal(byTag(byTag(panes[0], 'tbody')[0], 'tr').length, 231);
  assert.match(status.textContent, /230 条已全部加载/);
  assert.deepEqual(calls, [0, 100, 0, 100, 200]);
});

test('renderScheduleCompare 缺少 cardInfo 时仅显示冲突操作并说明接口不可用', async () => {
  globalThis.window = { reading: {} };
  const wrap = compare.renderScheduleCompare(scheduleItem({ detail: { incoming: incomingOp } }), {});
  await ticks();
  const panes = byClass(wrap, 'sync-compare-pane');
  assert.equal(byTag(byTag(panes[0], 'tbody')[0], 'tr').length, 1);
  assert.match(byClass(wrap, 'sync-history-status')[0].textContent, /接口不可用/);
  assert.equal(byTag(byTag(panes[1], 'tbody')[0], 'tr').length, 2);
});

test('待办排程冲突沿用同一分页契约并传入 todo 分类', async () => {
  const calls = [];
  globalThis.window = {
    reading: {
      cardInfo: async input => {
        calls.push(input);
        return { history: [], total: 0 };
      },
    },
  };
  const item = scheduleItem({
    detail: {
      local: { id: 'op-local', kind: 'reading', reviewedAt: 5000, action: 'read', afterState: '{}' },
      incoming: { id: 'op-incoming', kind: 'reading', reviewedAt: 6000, action: 'later', afterState: '{}' },
    },
  });
  assert.equal(compare.scheduleCategory(item), 'todo');
  const wrap = compare.renderScheduleCompare(item, {});
  await ticks();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].category, 'todo');
  const panes = byClass(wrap, 'sync-compare-pane');
  assert.equal(byTag(byTag(panes[0], 'tbody')[0], 'tr')[0].children.length, 6);
  assert.equal(byTag(byTag(panes[1], 'tbody')[0], 'tr')[0].children.length, 6);
});


test('同一历史事件发生撤销时双侧标红，分叉时间之后真正相同的记录不标红', () => {
  const before = makeRow(1, 100);
  const same = makeRow(2, 8000);
  const compared = history.assembleScheduleRows({
    category: 'review', detail: { local: localOp, incoming: incomingOp },
    localHistory: [before, same], peerHistory: [{...before, undone: !before.undone}, same],
  });
  for (const rows of [compared.left, compared.right]) {
    assert.equal(rows.find(r => r.id === before.id).diverged, true);
    assert.equal(rows.find(r => r.id === same.id).diverged, false);
  }
});
