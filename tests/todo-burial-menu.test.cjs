const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync,existsSync}=require('node:fs');
const {resolve,join,relative}=require('node:path');
const {setImmediate:tick}=require('node:timers/promises');
const dev=existsSync(join(__dirname,'browser-shell.cjs'))?resolve(__dirname,'..'):process.cwd();
const {mock}=require(join(dev,'tests/browser-shell.cjs'));
const {build}=require(require.resolve('esbuild',{paths:[dev]}));
async function load(){
  const {outputFiles}=await build({
    stdin:{resolveDir:join(dev,'src/ui'),contents:[
      "export {showContextMenu} from './primitives/context-menu'",
      "export {loadContextMenus,contextMenus} from './preferences/context-menu-settings'",
    ].join('\n')},
    platform:'node',format:'cjs',bundle:true,write:false,
    plugins:[{name:'menu',setup(b){
      b.onResolve({filter:/^\.\.\/primitives$/},()=>({path:join(dev,'src/ui/primitives/context-menu.ts')}));
      b.onLoad({filter:/[\\/]context-menu(-settings)?\.ts$/},a=>({
        contents:readFileSync(join(__dirname,'..',relative(dev,a.path)),'utf8'),loader:'ts',
      }));
    }}],
  });
  const m={exports:{}};
  new Function('module','exports','require',outputFiles[0].text)(m,m.exports,require);
  return m.exports;
}
test('待办树与浏览卡片右键只临时搁置，按事件撤销，检测卡入复习和暂停独立',async t=>{
  const ui=await load();
  const {el}=mock(t);
  const writes=[],undos=[],flags=[];
  let state,queued,saves=0,counts=0,refresh=0,present=0;
  const services={
    save:async()=>{saves++},enqueue:fn=>queued=fn(),recordUndo:entry=>undos.push(entry),message:assert.fail,
    studyRequest:async (action,input)=>{
      if(action==='nodeStudy')return {...state};
      if(action==='reviewRefresh')return {item:{id:'other'}};
      if(action==='previewStudyEnrollment')return {total:1,needChoice:0,choiceIds:[]};
      writes.push([action,input]);
      if(action==='setTodoBuried'){
        state.buriedTodo=input.buried;
        return {eventId:'operation-'+writes.length};
      }
      if(action==='setStudyEnabled')return {id:input.id};
      assert.fail('意外写入 '+action);
    },
  };
  const views={tree:{selectedForMove:()=>[]},session:{study:{item:{id:'other'}},present:async()=>{present++}},
    currentCardId:()=> 'n',browser:{visible:true,refresh:async()=>{refresh++}}};
  const deps={services,views,actions:{loadLaunch:async()=>{},prerequisiteItems:()=>[]},nodes:{},
    refresh:{patchCardFlags:(_,f)=>flags.push(f),applyCardBadge(){},counts:async()=>{counts++}}};
  const menu=el('context-menu'),id='搁置／取消搁置';
  const open=async(kind,changes={},browser=false)=>{
    state={enabled:true,pushEnabled:true,reviewEnabled:false,hold:false,dismissed:false,...changes};
    ui.showContextMenu(deps,{id:'n',kind},{clientX:5,clientY:5},browser);
    const find=key=>menu.children.find(b=>b.dataset?.action===key);
    const burial=find(id);
    if(burial)assert.equal(burial.disabled,true);
    await tick();
    return {burial,review:find('加入／暂停复习')};
  };
  for(const kind of ['topic','material','cloze'])for(const browser of [false,true])for(const buried of [false,true]){
    const {burial,review}=await open(kind,{buriedTodo:buried,buried:!buried},browser);
    assert.equal(!!review,kind==='cloze');
    assert.equal(burial.disabled,false);
    assert.equal(burial.textContent,buried?'取消搁置':'搁置');
    const before=writes.length;
    burial.onclick();await queued;
    const undo=undos.pop();
    assert.equal(undo.cardId,'n');
    let done=0;await undo.run(()=>done++);
    assert.equal(done,1);
    assert.deepEqual(writes.slice(before),[
      ['setTodoBuried',{id:'n',buried:!buried}],
      ['setTodoBuried',{id:'n',buried,undoEventId:'operation-'+(before+1)}],
    ]);
    assert.deepEqual(flags.slice(-2).map(f=>f.buriedTodo),[!buried,buried]);
    assert.equal(state.pushEnabled,true);
  }
  assert.deepEqual([saves,counts,refresh,present],[24,24,24,24]);
  for(const changes of [{hold:true},{reviewEnabled:true},{dismissed:true},{pushEnabled:false}]){
    const {burial}=await open('material',changes);
    assert.equal(burial.disabled,true);
    burial.onclick();await tick();
    assert.equal(writes.length,24);
  }
  const {review,burial}=await open('cloze',{reviewEnabled:true,pushEnabled:false});
  assert.equal(burial.hidden,true);
  assert.equal(review.textContent,'暂停复习');
  review.onclick();await queued;
  assert.deepEqual(writes.at(-1),['setStudyEnabled',{id:'n',enabled:false}]);
  const next=await open('cloze');
  assert.equal(next.review.textContent,'加入复习');
  next.review.onclick();await queued;
  assert.deepEqual(writes.at(-1),['setStudyEnabled',{id:'n',enabled:true}]);
  for(const kind of ['topic','material','cloze','browser'])assert.ok(ui.contextMenus[kind][2].includes(id));
  const legacy='搁置／恢复待办';
  const prior=globalThis.window;
  t.after(()=>{if(prior===undefined)delete globalThis.window;else globalThis.window=prior});
  globalThis.window={reading:{request:async()=>({material:{order:[legacy],hidden:[legacy]}})}};
  menu.querySelectorAll=selector=>selector==='button'?menu.children.filter(b=>b.dataset?.action):[];
  const originalAppend=menu.append.bind(menu);
  menu.append=(...items)=>{
    for(const item of items)item.remove=()=>{menu.children=menu.children.filter(c=>c!==item)};
    originalAppend(...items);
  };
  await ui.loadContextMenus();
  assert.equal((await open('material')).burial,undefined);
});
