// 真实冲突弹窗和双语词典。只替代 DOM、计时器与排程选择接口。
const test = require('node:test');
const assert = require('node:assert/strict');
const { resolve } = require('node:path');
const { outputFiles } = require('esbuild').buildSync({
  stdin: {
    resolveDir: resolve(__dirname, '../src'),
    contents: "export {showSyncConflicts} from './ui/preferences/sync-conflicts'; export {setLocale} from './core/i18n';",
  },
  bundle: true, format: 'cjs', platform: 'node', write: false, loader: { '.md': 'text' },
});

function element(tag) {
  return {
    tag, children: [], classList: { toggle() {} },
    style: {}, dataset: {}, focus() {}, setAttribute() {},
    addEventListener(type, listener) { this['on' + type] = listener; },
    getBoundingClientRect() { return { left: 0, top: 0 }; },
    showModal() { this.open = true; },
    close() { this.open = false; },
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    querySelectorAll(tag) {
      return this.children.flatMap(child => [...(child.tag === tag ? [child] : []), ...child.querySelectorAll(tag)]);
    },
  };
}

for (const locale of ['zh-CN', 'en']) {
  test('排程冲突逐条处理时区分同卡剩余、同名换卡和全部完成 ' + locale, async () => {
    const document = { body: element('body'), createElement: element };
    const group = (nodeId, files) => ({
      nodeId, title: '同名卡',
      items: files.map(file => ({ kind: 'schedule', selectable: true, file })),
    });
    const pending = [group('a', ['a1', 'a2']), group('b', ['b1'])];
    const resolved = [], timers = [];
    const reading = { async syncResolveConflict(file) { resolved.push(file); } };
    const mod = { exports: {} };
    new Function('module', 'exports', 'require', 'document', 'window', 'setTimeout', outputFiles[0].text)(
      mod, mod.exports, require, document, { reading }, fn => timers.push(fn),
    );
    mod.exports.setLocale(locale);
    mod.exports.showSyncConflicts(pending, 0, {
      async refresh() {},
      async reload() {
        return pending.map(g => ({ ...g, items: g.items.filter(i => !resolved.includes(i.file)) }))
          .filter(g => g.items.length);
      },
    });
    const dialog = document.body.children[0];
    const click = async () => {
      dialog.querySelectorAll('section')[0].querySelectorAll('button')[0].onclick();
      await new Promise(setImmediate);
      return dialog.querySelectorAll('p').find(p => p.className === 'browser-conflict-status').textContent;
    };
    const en = locale === 'en';
    const done = en ? 'The selected version was applied. ' : '已应用所选版本。 ';
    assert.equal(await click(), done + (en ? 'This card still has unresolved conflicts.' : '这张卡还有冲突待处理。'));
    assert.equal(await click(), done + (en ? 'Opened the next card.' : '已跳到下一张。'));
    assert.equal(timers.length, 0);
    assert.equal(await click(), en ? 'This window closes automatically.' : '窗口会自动关闭。');
    assert.deepEqual(resolved, ['a1', 'a2', 'b1']);
    assert.equal(timers.length, 1);
    timers[0]();
    assert.equal(dialog.open, false);
  });
}

test('冲突弹窗默认全屏、配统一窗口控制且不显示删除卡片入口', async () => {
  const document = { body: element('body'), createElement: element };
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', 'document', 'window', 'setTimeout', outputFiles[0].text)(
    mod, mod.exports, require, document, { reading: {} }, () => {},
  );
  mod.exports.setLocale('zh-CN');
  const regular = { nodeId: 'a', title: '普通卡', items: [{ kind: 'schedule', file: 'a1', selectable: false }] };
  const mismatch = {
    nodeId: 'b', title: '错配卡',
    items: [{ kind: 'schedule', file: 'b1', selectable: false, sourceMismatch: true }],
  };
  const handlers = {
    async discard() { throw Error('不应调用删除卡片'); },
    async refresh() {},
    async reload() { return [mismatch]; },
  };
  mod.exports.showSyncConflicts([regular, mismatch], 0, handlers);
  const dialog = document.body.children.at(-1);
  assert.ok(String(dialog.className).includes('expanded'), '冲突弹窗应默认全屏');
  assert.equal(dialog.querySelectorAll('button').some(b => b.textContent === '删除卡片'), false);
  assert.equal(dialog.children.some(el => el.className === 'browser-conflict-menu'), false);
  const winBtns = dialog.querySelectorAll('div').find(d => d.className === 'conflict-window-buttons');
  assert.ok(winBtns && winBtns.querySelectorAll('button').length === 3, '标题栏应有最小化/最大化/关闭按钮');
});

test('来源错配须保留本机父子结构和保留按钮，并隐藏删除后的子卡去向预览；正常冲突支持保留子卡和连同删除', async () => {
  const document={body:element('body'),createElement:element};
  const mod={exports:{}},calls=[];
  new Function('module','exports','require','document','window','setTimeout',outputFiles[0].text)(
    mod,mod.exports,require,document,{reading:{}},()=>{});
  mod.exports.setLocale('zh-CN');
  const node={id:'p',title:'父卡',kind:'topic'},children=[{id:'c',title:'子卡',kind:'cloze'}];
  const schedule={kind:'schedule',file:'same.json',selectable:false,sourceMismatch:true};
  const structure={kind:'structure',reason:'children',nodeId:'p',headId:'h',ids:['c'],canKeepLocal:true,
   preview:{local:{node,ancestors:[],children},incoming:{action:'delete'},
    promotePreview:{destinations:[{target:{id:'d',title:'上级',kind:'topic'},children}]}}};
  const items=[structure,schedule];
  const normalCalls=[];
  mod.exports.showSyncConflicts([{nodeId:'p',title:'父卡',items:[structure]}],0,{
    async resolveStructure(input){normalCalls.push(input);return {status:'applied'}},
    async reload(){return []},async refresh(){}
  });
  const normal=document.body.children.pop();
  assert.equal(normal.querySelectorAll('div').filter(d=>d.dataset.role==='promote-preview').length,1);
  assert.ok(normal.querySelectorAll('button').some(b=>b.textContent==='仅删除父卡并保留子卡'));
  const delAllBtn = normal.querySelectorAll('button').find(b=>b.textContent==='连同子卡一起删除');
  assert.ok(delAllBtn, '应提供连同子卡一起删除按钮');
  delAllBtn.onclick();
  const confirmAllBtn = normal.querySelectorAll('button').find(b=>b.textContent==='确认连同删除');
  assert.ok(confirmAllBtn);
  confirmAllBtn.onclick();
  await new Promise(setImmediate);
  assert.deepEqual(normalCalls, [{ nodeId:'p', headId:'h', childIds:['c'], choice:'delete-subtree' }]);
  mod.exports.showSyncConflicts([{nodeId:'p',title:'父卡',items}],0,{
    async resolveStructure(input){calls.push(input);return {status:'applied'}},
    async reload(){return []},async refresh(){}
  });
  const dialog=document.body.children[0];
  const section = dialog.querySelectorAll('section')[0];
  const pane = section.querySelectorAll('div').find(el => el.dataset.side === 'local');
  assert.ok(pane && !pane.hidden);
  assert.equal(pane.querySelectorAll('h4')[0].textContent, '本机结构');
  const labels = el => el.querySelectorAll('span').filter(s => s.className === 'sync-structure-title').map(s => s.textContent);
  assert.deepEqual(labels(pane), ['父卡', '子卡']);
  const buttons = section.querySelectorAll('button');
  assert.deepEqual(buttons.map(b => b.textContent), ['保留本机结构']);
  assert.ok(!buttons[0].hidden && !buttons[0].disabled);
  const previews = section.querySelectorAll('div').filter(d => d.dataset.role === 'promote-preview' && !d.hidden)
    .map(d => ({ heading: d.querySelectorAll('div')[0].textContent, labels: labels(d) }));
  buttons[0].onclick();
  await new Promise(setImmediate);
  assert.deepEqual(calls, [{ nodeId:'p', headId:'h', childIds:['c'], choice:'local' }]);
  assert.deepEqual(previews, [], '错配时不应显示删除父卡后的子卡去向');
});
