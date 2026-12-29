/** 桌面端卡片浏览器对齐回归：allTags 索引计划、层级标签 AND/OR、is:leech/卡型语法与纯 UI 辅助。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const os = require('node:os');
const { join, resolve } = require('node:path');
const { build } = require('esbuild');
const { Repository, StudyService, CardCatalog } = require('../dist/storage-test.cjs');

async function loadPureBrowserHelpers() {
  const { outputFiles } = await build({
    bundle: true,
    platform: 'node',
    write: false,
    format: 'cjs',
    stdin: {
      resolveDir: resolve(__dirname, '../src/ui/browser'),
      contents: `
        export { buildBrowserTagTree } from './browser-tags';
        export { recordSearchHistory, toggleSavedSearch, MAX_BROWSER_SEARCH_HISTORY } from './browser-search-bar';
        export { parseContainerPath, ContainerHistory, createContainerPath } from './browser-containers';
        export { browserRowClass, browserStateLabel, states } from './browser-table-columns';
      `,
    },
  });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', outputFiles[0].text)(require, mod, mod.exports);
  return mod.exports;
}

test('allTags 覆盖索引聚合零全表扫描，且支持层级标签 AND/OR 与 is:leech/卡型搜索', async t => {
  const dir = mkdtempSync(join(os.tmpdir(), 'browser-desktop-align-'));
  const db = new Repository(dir);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const now = Date.now();
  const study = await StudyService.create(db, () => now);
  const catalog = new CardCatalog(db, () => now);
  const folder = db.create({ kind: 'folder', title: '总目录' }).node;

  const make = (kind, title, tags = []) => {
    const node = db.create({ parentId: folder.id, kind, title }).node;
    db.save({ id: node.id, revision: 0, content: title, answer: kind === 'cloze' ? '答案' : '' });
    study.register(node.id);
    for (const tag of tags) study.setCardTag(node.id, tag, true);
    return node;
  };

  const cTopic = make('topic', '微积分主题', ['数学::微积分', '重点']);
  const cMat = make('material', '代数提取', ['数学/代数']);
  const cOther = make('topic', '数学史笔记', ['数学史']);
  const cCloze = make('cloze', '概率检测', ['数学::概率', 'leech']);
  const cDeleted = make('topic', '已删卡', ['数学::微积分']);
  db.remove(cDeleted.id);

  // 1. allTags 精确排除已删除卡与文件夹，且 EXPLAIN QUERY PLAN 走覆盖索引无全表 SCAN / TEMP B-TREE
  const tags = catalog.allTags();
  assert.deepEqual(
    tags.map(x => [x.tag, x.count]),
    [
      ['leech', 1],
      ['数学/代数', 1],
      ['数学::微积分', 1],
      ['数学::概率', 1],
      ['数学史', 1],
      ['重点', 1],
    ],
  );
  const plan = db
    .query(
      `EXPLAIN QUERY PLAN SELECT t.tag AS tag,COUNT(*) AS count FROM node_tags t JOIN nodes n ON n.id=t.node_id
       WHERE n.deleted_at IS NULL AND n.kind!='folder' GROUP BY t.tag ORDER BY t.tag`,
    )
    .all()
    .map(r => String(r.detail))
    .join(' | ');
  assert.ok(plan.includes('idx_node_tags_tag_node'), plan);
  assert.ok(!plan.includes('SCAN nodes') && !plan.includes('USE TEMP B-TREE'), plan);

  // 2. 层级标签前缀匹配（匹配 数学::* 与 数学/*，不误匹配 数学史）
  const mathHits = catalog.list({ tags: ['数学'], tagMode: 'and' }).items.map(r => r.id).sort();
  assert.deepEqual(mathHits, [cTopic.id, cMat.id, cCloze.id].sort());
  assert.ok(!mathHits.includes(cOther.id));

  // 3. AND vs OR 标签组合
  const andHits = catalog.list({ tags: ['数学', '重点'], tagMode: 'and' }).items.map(r => r.id);
  assert.deepEqual(andHits, [cTopic.id]);
  const orHits = catalog.list({ tags: ['重点', '数学史'], tagMode: 'or' }).items.map(r => r.id).sort();
  assert.deepEqual(orHits, [cTopic.id, cOther.id].sort());

  // 4. Anki 语法 is:leech / is:topic / is:material / is:cloze
  assert.deepEqual(catalog.list({ query: 'is:leech' }).items.map(r => r.id), [cCloze.id]);
  assert.deepEqual(
    catalog.list({ query: 'is:topic' }).items.map(r => r.id).sort(),
    [cTopic.id, cOther.id].sort(),
  );
  assert.deepEqual(catalog.list({ query: 'is:material' }).items.map(r => r.id), [cMat.id]);
  assert.deepEqual(catalog.list({ query: 'is:cloze' }).items.map(r => r.id), [cCloze.id]);
  assert.deepEqual(
    catalog.list({ query: 'is:material OR is:cloze' }).items.map(r => r.id).sort(),
    [cMat.id, cCloze.id].sort(),
  );
});

test('桌面端浏览器纯辅助：层级标签树、12 条历史/收藏、路径解析与方案 A/R2 行类', async () => {
  const {
    buildBrowserTagTree,
    recordSearchHistory,
    toggleSavedSearch,
    MAX_BROWSER_SEARCH_HISTORY,
    parseContainerPath,
    ContainerHistory,
    browserRowClass,
    browserStateLabel,
    states,
  } = await loadPureBrowserHelpers();

  // 1. 统一 leech 术语 + 方案 A/R2 行类与树右侧去冗余状态字
  assert.equal(states.leech, 'leech');
  assert.equal(browserRowClass({ kind: 'cloze', state: 'suspended', hold: false }), 'is-paused');
  assert.equal(browserRowClass({ kind: 'topic', state: 'hold', hold: true }), 'is-hold');
  assert.equal(browserRowClass({ kind: 'topic', state: 'push', hold: false }), '');
  assert.equal(browserStateLabel({ kind: 'cloze', state: 'suspended', hold: false }), '');
  assert.equal(browserStateLabel({ kind: 'topic', state: 'hold', hold: true }), '');
  assert.equal(browserStateLabel({ kind: 'cloze', state: 'new', hold: false }), '新卡');

  // 2. 层级标签树缩进与计数
  const tree = buildBrowserTagTree([
    { tag: '数学::代数', count: 2 },
    { tag: '数学::几何', count: 3 },
    { tag: 'hold', count: 1 },
    { tag: 'leech', count: 4 },
  ]);
  const mathNode = tree.find(n => n.full === '数学');
  assert.equal(mathNode.depth, 0);
  assert.equal(mathNode.count, 5);
  assert.equal(tree.find(n => n.full === '数学::代数').depth, 1);
  assert.equal(tree.find(n => n.full === 'hold').label, '留存判断');
  assert.equal(tree.find(n => n.full === 'leech').label, 'leech');

  // 3. 12 条搜索历史去重与封顶 + 我的搜索收藏切换
  let hist = [];
  for (let i = 1; i <= 15; i++) hist = recordSearchHistory(hist, `q${i}`);
  assert.equal(hist.length, MAX_BROWSER_SEARCH_HISTORY);
  assert.equal(hist[0], 'q15');
  assert.equal(hist.at(-1), 'q4');
  hist = recordSearchHistory(hist, 'q10');
  assert.equal(hist[0], 'q10');
  assert.equal(hist.length, 12);

  let saved = [];
  const added = toggleSavedSearch(saved, 'is:leech');
  assert.equal(added.saved, true);
  saved = added.list;
  assert.deepEqual(saved, ['is:leech']);
  const removed = toggleSavedSearch(saved, 'is:leech');
  assert.equal(removed.saved, false);
  assert.deepEqual(removed.list, []);

  // 4. 多级容器路径解析（/ 与 ::）与撤回栈
  assert.deepEqual(parseContainerPath(' 数学 / 微积分 :: 极限 '), ['数学', '微积分', '极限']);
  const ch = new ContainerHistory();
  assert.equal(ch.canUndo, false);
  ch.push(null);
  ch.push('f1');
  assert.equal(ch.canUndo, true);
  assert.deepEqual(ch.pop(), { ok: true, value: 'f1' });
  assert.deepEqual(ch.pop(), { ok: true, value: null });
  assert.deepEqual(ch.pop(), { ok: false });
});

test('右键剪切/复制/粘贴菜单：原生输入框/只读选区与受信任 edit-action IPC 契约', async () => {
  const { outputFiles } = await build({
    bundle: true,
    platform: 'node',
    write: false,
    format: 'cjs',
    external: ['electron'],
    stdin: {
      resolveDir: resolve(__dirname, '../src/app/window-host'),
      contents: `export { attachDefaultContextMenu, registerEditActionIpc } from './context-menu';`,
    },
  });
  const popups = [];
  const fakeElectron = {
    Menu: { buildFromTemplate: tpl => ({ popup: () => popups.push(tpl) }) },
    shell: { openExternal() {} },
  };
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', outputFiles[0].text)(
    id => (id === 'electron' ? fakeElectron : require(id)),
    mod,
    mod.exports,
  );
  const { attachDefaultContextMenu, registerEditActionIpc } = mod.exports;
  let onContextMenu;
  attachDefaultContextMenu({ on: (ev, fn) => { if (ev === 'context-menu') onContextMenu = fn; } });
  onContextMenu({}, { isEditable: true, selectionText: 'abc', editFlags: { canCut: true, canCopy: true, canPaste: true, canSelectAll: true } });
  assert.deepEqual(popups[0].map(i => i.label || i.type), ['剪切', '复制', '粘贴', 'separator', '全选']);
  onContextMenu({}, { isEditable: false, selectionText: '只读选中', editFlags: { canCut: false, canCopy: true, canPaste: false, canSelectAll: false } });
  assert.deepEqual(popups[1].map(i => i.label), ['复制']);
  onContextMenu({}, { isEditable: false, selectionText: '   ', editFlags: { canCut: false, canCopy: false, canPaste: false, canSelectAll: false } });
  assert.equal(popups.length, 2);

  const ipcHandlers = new Map();
  registerEditActionIpc({ on: (ch, fn) => ipcHandlers.set(ch, fn) }, sender => sender.allowed === true);
  const fired = [];
  const allowedSender = { allowed: true, isDestroyed: () => false, cut: () => fired.push('cut'), copy: () => fired.push('copy'), paste: () => fired.push('paste') };
  const blockedSender = { allowed: false, isDestroyed: () => false, cut: () => fired.push('bad'), copy: () => fired.push('bad'), paste: () => fired.push('bad') };
  const handle = ipcHandlers.get('reading:edit-action');
  handle({ sender: allowedSender }, 'cut');
  handle({ sender: allowedSender }, 'copy');
  handle({ sender: allowedSender }, 'paste');
  handle({ sender: blockedSender }, 'paste');
  assert.deepEqual(fired, ['cut', 'copy', 'paste']);
});

test('多级容器创建接受裸编号和对象，逐级传递父编号', async t => {
  const { createContainerPath } = await loadPureBrowserHelpers();
  const old = global.window;
  t.after(() => { if (old) global.window = old; else delete global.window; });
  for (const zone of ['review', 'system']) {
    const parents = [];
    global.window = { reading: { request: async (action, input) => {
      assert.equal(action, 'zoneCreateContainer');
      assert.equal(input.zone, zone);
      parents.push(input.parentId);
      return input.title === '父' ? 'a' : { id: 'b' };
    } } };
    assert.equal(await createContainerPath(zone, '父/子::孙', [{id:'c',parentId:'b',title:'孙'}]), 'c');
    assert.deepEqual(parents, [null,'a']);
  }
});
