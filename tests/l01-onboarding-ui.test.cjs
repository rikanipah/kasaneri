const assert = require('node:assert/strict');
const {test} = require('node:test');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {setImmediate:tick} = require('node:timers/promises');
const esbuild = require(require.resolve('esbuild', {paths:[process.cwd()]}));
const read = name => readFileSync(join(__dirname, '../src', name), 'utf8');
function load(name, imports, globals) {
  const module = {exports:{}};
  const {code}=esbuild.transformSync(read(name), {loader:'ts',format:'cjs',target:'es2022'});
  new Function('module','exports','require',...Object.keys(globals), code)(
    module,module.exports,id=>{ assert.ok(id in imports,id); return imports[id]; }, ...Object.values(globals));
  return module.exports;
}
function setup({en=false,defaults={name:'Study',path:'D:\\Root'},choose='',submit=()=>{},inspect='available',child=''}={}) {
  const html=read('ui/onboarding.html'),calls=[];
  const els=new Map([['form',{}],['button[type=submit]',{}]]);
  for(const [,tag,id] of html.matchAll(/<([^>]*?id="([^"]+)"[^>]*)>/gu)){
    els.set('#'+id,{value:'',checked:tag.includes(' checked'),hidden:tag.includes(' hidden')});
  }
  const el=id=>{assert.ok(els.has(id),id);return els.get(id)};
  const translated=[...html.matchAll(/data-i18n(?:\s+[^>]*)?>([^<]+)</gu)].map(m=>({textContent:m[1]}));
  const document={documentElement:{dataset:{}},querySelector:el,querySelectorAll:sel=>sel==='[data-i18n]'?translated:[]};
  const ipcRenderer={invoke:async(action,input)=>{
    calls.push([action,input]);
    if(action==='onboarding:defaults')return defaults;
    if(action==='onboarding:choose')return typeof choose==='function'?choose(input):choose;
    if(action==='onboarding:inspect')return typeof inspect==='function'?inspect(input):inspect;
    if(action==='onboarding:child')return typeof child==='function'?child(input):child;
    if(action==='onboarding:submit')return submit(input);
    assert.equal(action,'onboarding:cancel');
  }};
  const window={addEventListener:(key,fn)=>{assert.equal(key,'DOMContentLoaded');fn()}};
  const media={matches:true,addEventListener(key,fn){assert.equal(key,'change');this.change=fn}};
  window.matchMedia=query=>{assert.equal(query,'(prefers-color-scheme: light)');return media};
  let themeChanged;
  ipcRenderer.on=(key,fn)=>{assert.equal(key,'reading:theme');themeChanged=fn};
  const globals={document,window,location:{search:en?'?locale=en':''}};
  const theme=load('app/window-theme.ts',{electron:{ipcRenderer}},globals);
  load('app/onboarding-preload.ts',{electron:{ipcRenderer},'./window-theme':theme},globals);
  if(en)for(const label of translated)assert.doesNotMatch(label.textContent,/\p{Script=Han}/u);
  const mode=creating=>{
    el('#create').checked=creating;el('#open').checked=!creating;
    el(creating?'#create':'#open').onchange();
  };
  const fill=(id,value)=>{el(id).value=value;el(id).oninput()};
  return {media,themeChanged,root:document.documentElement,calls,mode,fill,el,submit:()=>el('form').onsubmit({preventDefault(){}})};
}
test('首建名称与目标目录独立，选目录取消不清空，重复提交只发一次',async()=>{
  const h=setup();await tick();
  assert.equal(h.el('#preview').textContent,'D:\\Root');
  await h.el('#choose').onclick();
  assert.equal(h.el('#library-path').value,'D:\\Root');
  h.fill('#library-name','   ');await h.submit();
  assert.equal(h.calls.length,2);
  h.fill('#library-name','学习 ノート');h.fill('#library-path','D:\\Other\\');
  assert.doesNotMatch(read('ui/onboarding.html'), /id="backup"|自动备份新资料库|id="library-label"|目录名称/);
  assert.match(read('ui/onboarding.html'), /for="library-name">资料库名称</);
  assert.equal(h.el('#preview').textContent,'D:\\Other\\');
  await Promise.all([h.submit(),h.submit()]);
  assert.deepEqual(h.calls.slice(1),[
    ['onboarding:choose','create'],
    ['onboarding:submit',{mode:'createAt',name:'学习 ノート',path:'D:\\Other\\',backup:false,sync:true}],
  ]);
});
test('中英文切换模式，保留各自路径，打开已有库不传新库设置',async()=>{
  const h=setup({en:true,choose:'D:\\Old'});await tick();
  assert.equal(h.el('button[type=submit]').textContent,'Create library');
  h.mode(false);
  assert.equal(h.el('#library-path').value,'');
  assert.equal(h.el('#options').disabled,true);
  assert.equal(h.el('#library-name').disabled,true);
  assert.equal(h.el('button[type=submit]').textContent,'Open library');
  await h.el('#choose').onclick();h.mode(true);
  assert.equal(h.el('#library-path').value,'D:\\Root');h.mode(false);
  await h.submit();
  assert.deepEqual(h.calls.slice(1),[
    ['onboarding:choose','open'],['onboarding:submit',{mode:'open',path:'D:\\Old'}],
  ]);
});
test('晚到的默认值不覆盖用户输入，失败可纠正并重试，退出不建库',async()=>{
  let resolve;
  const defaults=new Promise(r=>{resolve=r});
  const h=setup({defaults,submit:({name})=>{if(name==='NUL')throw Error('无效库名')}});
  h.fill('#library-name','NUL');h.fill('#library-path','D:\\');
  resolve({name:'Default',path:'C:\\'});await tick();
  assert.equal(h.el('#preview').textContent,'D:\\');
  await h.submit();assert.equal(h.el('#error').textContent,'无效库名');
  assert.equal(h.el('#library-name').disabled,false);
  h.fill('#library-name','Study');await h.submit();assert.equal(h.el('#error').textContent,'');
  const exit=setup();await tick();await exit.el('#cancel').onclick();
  assert.deepEqual(exit.calls.map(c=>c[0]),['onboarding:defaults','onboarding:cancel']);
});
test('后建先保存再选择目录，重入、保存失败和取消均不切库，确认时切至所建库', async () => {
  const el = () => ({
    children: [],
    replaceChildren() {
      this.children = [];
    },
    append(...items) {
      this.children.push(...items);
    },
    setAttribute() {},
    classList: { add() {}, remove() {} },
    getBoundingClientRect() {
      return { left: 0, bottom: 0 };
    },
  });
  const menu = el(),
    button = el(),
    calls = [];
  const registry = { activeId: 'old', libraries: [{ name: 'Existing', id: 'old', layout: 'named' }] };
  let action = 'fail';
  const reading = {
    librariesList: async () => registry,
    manageLibraries: async () => {
      calls.push('manage');
      return action === 'cancel' ? null : { action: 'switch', id: 'new' };
    },
    librariesSwitch: async id => calls.push(id),
  };
  const { mountLibrarySwitcher } = load(
    'ui/preferences/library-switcher.ts',
    {
      '../../core/i18n': { t: s => s },
      '../primitives': { icon: () => '', positionMenu() {} },
    },
    { window: { reading }, document: { createElement: el }, MouseEvent: class {} },
  );
  mountLibrarySwitcher({
    menu,
    button,
    enabled: true,
    ask: async () => ' 学习 ノート ',
    message: s => calls.push(s),
    save: async () => {
      calls.push('save');
      if (action === 'fail') throw Error('save failed');
    },
  });
  button.onclick();
  await tick();
  const collectItems = node => (node.children || []).flatMap(child => (child.onclick ? [child] : collectItems(child)));
  const menuItems = collectItems(menu);
  assert.deepEqual(
    menuItems.map(item => item.textContent),
    ['✓ Existing', '管理资料库…'],
  );
  const create = menuItems.find(item => item.textContent === '管理资料库…');
  create.onclick();
  await tick();
  assert.deepEqual(calls.splice(0), ['save', 'save failed']);
  action = 'cancel';
  create.onclick();
  await tick();
  assert.deepEqual(calls.splice(0), ['save', 'manage']);
  action = 'ok';
  create.onclick();
  create.onclick();
  await tick();
  assert.deepEqual(calls, ['save', 'manage', 'save', 'new']);
});

test('窗口默认深色，系统变化只影响跟随系统，明确选择的模式优先',()=>{
  const {media,themeChanged,root}=setup();
  assert.equal(root.dataset.theme,'dark');
  themeChanged(null,'system');
  assert.equal(root.dataset.theme,'light');
  media.matches=false;
  media.change();
  assert.equal(root.dataset.theme,'dark');
  assert.equal(root.dataset.themeMode,'system');
  themeChanged(null,'light');
  media.change();
  assert.equal(root.dataset.theme,'light');
  themeChanged(null,'dark');
  media.matches=true;
  media.change();
  assert.equal(root.dataset.theme,'dark');
});

test('管理资料库窗口保留整库备份与独立新库导入，不再提供跨库导出与合并入口', async () => {
  // 依据 md/对齐/01-数据.md:162：资料库管理窗口只保留整库备份、独立新库导入、同步等入口。
  class El {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.textContent = '';
      this.innerHTML = '';
      this.hidden = false;
      this.dataset = {};
      this.style = {};
      this.attributes = new Map();
      this.classList = { add() {}, remove() {} };
    }
    append(...nodes) {
      this.children.push(...nodes);
    }
    replaceChildren(...nodes) {
      this.children = [...nodes];
    }
    setAttribute(name, value) {
      this.attributes.set(name, String(value));
    }
    addEventListener() {}
    querySelector(selector) {
      if (selector === 'button') return this.children.find(child => child.tagName === 'BUTTON') ?? null;
      if (selector === 'details') return this.children.find(child => child.tagName === 'DETAILS') ?? null;
      return null;
    }
    showPopover() {}
    hidePopover() {}
    focus() {}
    select() {}
    getBoundingClientRect() {
      return { left: 0, top: 0, right: 10, bottom: 10 };
    }
  }
  const main = new El('main');
  const document = {
    documentElement: { lang: '', dataset: {} },
    title: '',
    createElement: tag => new El(tag),
    querySelector: selector => (selector === 'main' ? main : null),
    addEventListener() {},
  };
  const window = { addEventListener() {}, close() {}, innerWidth: 900, innerHeight: 640 };
  const registry = {
    activeId: 'active',
    libraries: [
      { id: 'active', name: 'Active', sharedId: 'shared-active', path: 'C:/active', layout: 'named' },
      { id: 'other', name: 'Other', sharedId: 'shared-other', path: 'C:/other', layout: 'named' },
    ],
  };
  const ipcRenderer = {
    invoke: async action => {
      assert.equal(action, 'manager:list');
      return registry;
    },
    send() {},
  };
  const { mountChooser } = load(
    'app/library-chooser.ts',
    {
      '../ui/primitives': { setIcon: el => (el.innerHTML = '') },
      electron: { ipcRenderer },
      '../core/i18n': { getLocale: () => 'zh-CN', t: text => text },
    },
    { document, window, ipcRenderer, navigator: { clipboard: { writeText: async () => {} } } },
  );
  mountChooser();
  await tick();
  await tick();
  const buttons = [];
  const collect = node => {
    if (node.tagName === 'BUTTON') buttons.push(node.textContent);
    for (const child of node.children) if (typeof child !== 'string') collect(child);
  };
  collect(main);
  const text = node =>
    [node.textContent, ...node.children.map(child => (typeof child === 'string' ? child : text(child)))].join(' ');
  assert.equal(buttons.includes('直接导入到当前库…'), false);
  assert.equal(buttons.includes('将当前库导出到此库…'), false);
  assert.equal(buttons.some(label => /合并|导出到其他资料库/.test(label)), false);
  assert.ok(buttons.includes('导出当前资料库…'));
  assert.ok(buttons.includes('快照与回收站'));
  assert.ok(buttons.includes('同步管理'));
  assert.match(text(main), /导入为独立新库/);
  assert.match(text(main), /从 \.kn 文件导入，不合并到当前库。/);
});

const flush = async () => {
  for (let i = 0; i < 6; i++) await tick();
};

test('选择新建目录后自动检查，空目录不显示阻断并可正常提交', async () => {
  const h = setup({choose: 'D:\\Empty', inspect: 'available'});
  await tick();
  h.fill('#library-name', '我的库');
  await h.el('#choose').onclick();
  await flush();
  assert.deepEqual(h.calls.slice(1), [
    ['onboarding:choose', 'create'],
    ['onboarding:inspect', 'D:\\Empty'],
  ]);
  assert.equal(h.el('#library-path').value, 'D:\\Empty');
  assert.equal(h.el('#library-name').value, '我的库');
  assert.equal(h.el('#open-existing').hidden, true);
  assert.equal(h.el('#new-child').hidden, true);
  await h.submit();
  assert.deepEqual(h.calls.at(-1), [
    'onboarding:submit',
    {mode: 'createAt', name: '我的库', path: 'D:\\Empty', backup: false, sync: true},
  ]);
});

test('已有资料库目录显示打开入口，不自动提交，点击以打开模式提交且保留库名', async () => {
  const h = setup({choose: 'D:\\Existing', inspect: 'existing'});
  await tick();
  h.fill('#library-name', '保留名称');
  await h.el('#choose').onclick();
  await flush();
  assert.equal(h.el('#error').textContent, '此目录已有资料库');
  assert.equal(h.el('#choose').textContent, '重新选择');
  assert.equal(h.el('#library-name').value, '保留名称');
  assert.equal(h.el('#open-existing').hidden, false);
  assert.equal(h.el('#new-child').hidden, true);
  assert.equal(h.calls.filter(c => c[0] === 'onboarding:submit').length, 0);
  const before = h.calls.length;
  await h.el('#open-existing').onclick();
  await flush();
  assert.deepEqual(h.calls.slice(before), [
    ['onboarding:submit', {mode: 'open', path: 'D:\\Existing'}],
  ]);
});

test('非空目录显示新建子目录入口，点击调用 child 接收路径与库名并自动检查且不提交', async () => {
  const h = setup({
    choose: 'D:\\Busy',
    inspect: path => (path === 'D:\\Busy\\Study' ? 'available' : 'occupied'),
    child: ({path, name}) => `${path}\\${name}`,
  });
  await tick();
  h.fill('#library-name', 'Study');
  await h.el('#choose').onclick();
  await flush();
  assert.equal(h.el('#error').textContent, '此目录非空，请选择空目录或新建子目录');
  assert.equal(h.el('#new-child').hidden, false);
  assert.equal(h.el('#open-existing').hidden, true);
  const before = h.calls.length;
  await h.el('#new-child').onclick();
  await flush();
  assert.deepEqual(h.calls.slice(before), [
    ['onboarding:child', {path: 'D:\\Busy', name: 'Study'}],
    ['onboarding:inspect', 'D:\\Busy\\Study'],
  ]);
  assert.equal(h.calls.filter(c => c[0] === 'onboarding:submit').length, 0);
  assert.equal(h.el('#library-path').value, 'D:\\Busy\\Study');
  assert.equal(h.el('#library-name').value, 'Study');
  assert.equal(h.el('#new-child').hidden, true);
  assert.equal(h.el('#open-existing').hidden, true);
});

test('新建子目录结果仍被占用或已有库时继续阻断，不提交也不丢库名', async () => {
  const occupied = setup({
    choose: 'D:\\Busy',
    inspect: 'occupied',
    child: ({path, name}) => `${path}\\${name}`,
  });
  await tick();
  occupied.fill('#library-name', 'Study');
  await occupied.el('#choose').onclick();
  await flush();
  await occupied.el('#new-child').onclick();
  await flush();
  assert.equal(occupied.el('#new-child').hidden, false);
  assert.equal(occupied.el('#open-existing').hidden, true);
  assert.equal(occupied.el('#library-name').value, 'Study');
  assert.equal(occupied.calls.filter(c => c[0] === 'onboarding:submit').length, 0);

  const existing = setup({
    choose: 'D:\\Busy',
    inspect: path => (path === 'D:\\Busy\\Study' ? 'existing' : 'occupied'),
    child: ({path, name}) => `${path}\\${name}`,
  });
  await tick();
  existing.fill('#library-name', 'Study');
  await existing.el('#choose').onclick();
  await flush();
  await existing.el('#new-child').onclick();
  await flush();
  assert.equal(existing.el('#open-existing').hidden, false);
  assert.equal(existing.el('#new-child').hidden, true);
  assert.equal(existing.el('#library-path').value, 'D:\\Busy\\Study');
  assert.equal(existing.calls.filter(c => c[0] === 'onboarding:submit').length, 0);
});

test('重新选择目录保留库名，切回可用目录后解除阻断', async () => {
  let pick = 'D:\\Busy';
  const h = setup({
    choose: () => pick,
    inspect: path => (path === 'D:\\Busy' ? 'occupied' : 'available'),
  });
  await tick();
  h.fill('#library-name', '我的库');
  await h.el('#choose').onclick();
  await flush();
  assert.equal(h.el('#new-child').hidden, false);
  pick = 'D:\\Clean';
  await h.el('#choose').onclick();
  await flush();
  assert.equal(h.el('#library-name').value, '我的库');
  assert.equal(h.el('#library-path').value, 'D:\\Clean');
  assert.equal(h.el('#new-child').hidden, true);
  assert.equal(h.el('#open-existing').hidden, true);
  assert.deepEqual(
    h.calls.filter(c => c[0] === 'onboarding:inspect').map(c => c[1]),
    ['D:\\Busy', 'D:\\Clean'],
  );
});

test('提交时返回 existing 或 occupied 须显示对应阻断入口', async () => {
  for (const [status, shown, hidden] of [
    ['existing', '#open-existing', '#new-child'],
    ['occupied', '#new-child', '#open-existing'],
  ]) {
    const h = setup({submit: () => status});
    await tick();
    h.fill('#library-name', 'Study');
    h.fill('#library-path', 'D:\\Race');
    await h.submit();
    await flush();
    assert.equal(h.el(shown).hidden, false);
    assert.equal(h.el(hidden).hidden, true);
    assert.equal(h.el('#library-path').value, 'D:\\Race');
    assert.equal(h.el('#library-name').value, 'Study');
  }
  const h = setup({submit: () => 'existing'});
  await tick();
  h.fill('#library-path', 'D:\\Race');
  await h.submit();
  await flush();
  const before = h.calls.length;
  await h.el('#open-existing').onclick();
  await flush();
  assert.deepEqual(h.calls.slice(before), [
    ['onboarding:submit', {mode: 'open', path: 'D:\\Race'}],
  ]);
});
