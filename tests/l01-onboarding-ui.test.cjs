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
function setup({en=false,defaults={name:'Study',path:'D:\\Root'},choose='',submit=()=>{}}={}) {
  const html=read('ui/onboarding.html'),calls=[];
  const els=new Map([['form',{}],['button[type=submit]',{}]]);
  for(const [,tag,id] of html.matchAll(/<([^>]*?id="([^"]+)"[^>]*)>/gu)){
    els.set('#'+id,{value:'',checked:tag.includes(' checked'),hidden:tag.includes(' hidden')});
  }
  const el=id=>{assert.ok(els.has(id),id);return els.get(id)};
  const translated=[...html.matchAll(/data-i18n(?:\s+[^>]*)?>([^<]+)</gu)].map(m=>({textContent:m[1]}));
  const document={documentElement:{},querySelector:el,querySelectorAll:sel=>sel==='[data-i18n]'?translated:[]};
  const ipcRenderer={invoke:async(action,input)=>{
    calls.push([action,input]);
    if(action==='onboarding:defaults')return defaults;
    if(action==='onboarding:choose')return choose;
    if(action==='onboarding:submit')return submit(input);
    assert.equal(action,'onboarding:cancel');
  }};
  const window={addEventListener:(key,fn)=>{assert.equal(key,'DOMContentLoaded');fn()}};
  load('app/onboarding-preload.ts',{electron:{ipcRenderer}},{document,window,location:{search:en?'?locale=en':''}});
  if(en)for(const label of translated)assert.doesNotMatch(label.textContent,/\p{Script=Han}/u);
  const mode=creating=>{
    el('#create').checked=creating;el('#open').checked=!creating;
    el(creating?'#create':'#open').onchange();
  };
  const fill=(id,value)=>{el(id).value=value;el(id).oninput()};
  return {calls,mode,fill,el,submit:()=>el('form').onsubmit({preventDefault(){}})};
}
test('首建可编辑名称与父目录，选目录取消不清空，重复提交只发一次',async()=>{
  const h=setup();await tick();
  assert.equal(h.el('#preview').textContent,'D:\\Root\\Study');
  await h.el('#choose').onclick();
  assert.equal(h.el('#library-path').value,'D:\\Root');
  h.fill('#library-name','   ');await h.submit();
  assert.equal(h.calls.length,2);
  h.fill('#library-name','学习 ノート');h.fill('#library-path','D:\\Other\\');
  assert.doesNotMatch(read('ui/onboarding.html'), /id="backup"|自动备份新资料库/);
  assert.equal(h.el('#preview').textContent,'D:\\Other\\学习 ノート');
  await Promise.all([h.submit(),h.submit()]);
  assert.deepEqual(h.calls.slice(1),[
    ['onboarding:choose','create'],
    ['onboarding:submit',{mode:'create',name:'学习 ノート',path:'D:\\Other\\',backup:false,sync:true}],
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
  assert.equal(h.el('#preview').textContent,'D:\\NUL');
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
  assert.deepEqual(
    menu.children.filter(item => item.onclick).map(item => item.textContent),
    ['✓ Existing', '管理资料库…'],
  );
  const create = menu.children.find(item => item.textContent === '管理资料库…');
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
