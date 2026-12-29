// 真实 IPC 注册、Worker 动作和面板源码。模拟 Electron 发送方、预加载调用与 DOM。
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const root=path.resolve(__dirname,'..');
const {openLibraryV48,exchangeReadingPoints}=require('../dist/storage-test.cjs');
const document={createElement(tag){
  return {tag,children:[],style:{},dataset:{},classList:{add(){},remove(){}},setAttribute(){},
    cloneNode(){return document.createElement(this.tag)},
    append(...nodes){this.children.push(...nodes)},replaceChildren(...nodes){this.children=nodes},
    get all(){return [this,...this.children.flatMap(c=>c.all)]},
    get text(){return this.all.map(c=>c.textContent).filter(Boolean).join(' ')},
  };
},createDocumentFragment(){return document.createElement('fragment')}};
const window={reading:{}};
const wait=()=>new Promise(r=>setImmediate(r));
const api=require('esbuild').build({
  stdin:{resolveDir:root,contents:[
    "export {createConflictManager} from './src/features/sync/conflict-manager';",
    "export {countConflictItems,groupStructureSections,splitConflictItems,structureSectionOf} from './src/features/sync/conflict-sections';",
    "export {conflictCountSpan} from './src/ui/preferences/sync-overview/index';",
    "export {registerSyncIpc} from './src/sync/runtime/ipc-bridge';",
    "export {READING_POINT_HANDLERS} from './src/worker/handlers/reading-points';",
    "export {setLocale} from './src/core/i18n';",
  ].join('\n')},
  bundle:true,format:'cjs',platform:'node',write:false,external:['sharp','electron'],loader:{'.md':'text'},
}).then(({outputFiles})=>{
  const mod={exports:{}};
  new Function('module','exports','require','document','window',outputFiles[0].text)(mod,mod.exports,require,document,window);
  return mod.exports;
});
test('只读 IPC 验证来源与游标，实际 Worker 不写库，双语返回不含裁决字段',async t=>{
  const {registerSyncIpc,READING_POINT_HANDLERS,setLocale}=await api;
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'point-panel-'));
  const db=(await openLibraryV48(path.join(dir,'db'),path.join(dir,'bak'),Date.now())).repository;
  t.after(()=>{db.close();fs.rmSync(dir,{recursive:true,force:true,maxRetries:3})});
  const id=db.create({kind:'topic',title:'Title',content:'Test',parentId:db.create({kind:'folder',title:'Folder'}).node.id}).node.id;
  const key='cardReadingPoints:'+id,h='syncPointHistoryV1:'+id;
  const mark=name=>[{id:'p',name,section:'question',ranges:[{start:0,end:2}]}];
  db.setSetting(key,mark('old'));
  exchangeReadingPoints(db,id);
  const initial=db.getSetting(h);
  db.setSetting(key,[]);
  const right=exchangeReadingPoints(db,id).events;
  db.setSetting(h,initial);
  db.setSetting(key,mark('<b>left</b>'));
  assert.equal(exchangeReadingPoints(db,id,right).conflicts.length,1);
  const actions=[],map=new Map();
  registerSyncIpc({handle:(k,v)=>map.set(k,v)},{
    windows:{canHandleConflicts:sender=>sender==='trusted'},
    database:{call:(action,body)=>{
      actions.push(action);assert.equal(action,'syncPointIssues');
      return READING_POINT_HANDLERS[action]({repository:db},body,body);
    }}
  });
  const handle=map.get('sync:point-issues');
  await assert.rejects(handle({sender:'other'},null));
  await assert.rejects(handle({sender:'trusted'},{choice:'discard'}));
  await assert.rejects(handle({sender:'trusted'},[]));
  assert.equal(actions.length,0);
  window.reading.syncPointIssues=cursor=>handle({sender:'trusted'},cursor);
  await assert.rejects(window.reading.syncPointIssues({cardId:'*',pointId:'foo'}));
  await assert.rejects(window.reading.syncPointIssues({cardId:id,pointId:'x'.repeat(129)}));
  const changes=()=>db.query('SELECT total_changes() AS n').get().n;
  const before=changes();
  db.query('PRAGMA query_only=ON').run();
  for(const locale of ['zh-CN','en']){
    setLocale(locale);
    const page=await window.reading.syncPointIssues(null);
    assert.ok(Array.isArray(page.items));
    if(locale==='en')assert.doesNotMatch(JSON.stringify(page),/[\u3400-\u9fff]/u);
  }
  assert.equal(changes(),before);
});
test('桌面同步冲突面板不再挂载阅读点专属栏，正文冲突仍进入内容栏',async()=>{
  const {createConflictManager,setLocale}=await api;
  setLocale('zh-CN');
  const pointCalls=[];
  window.reading={
    syncClearRatings:async()=>[],
    syncConflicts:async()=>({count:1,items:[
      {nodeId:'card-1',kind:'content',versions:[{id:'v1',value:{title:'正文冲突'}}]},
    ]}),
    syncConflictHistory:async()=>({content:[],schedule:[]}),
    syncPointIssues:async()=>{
      pointCalls.push('points');
      return {items:[{cardId:'card-1',pointId:'point-1',cardState:'active',title:'Card',status:'conflict',branches:[],missing:[],local:'unseen'}],next:null};
    },
  };
  const hosts={};
  for(const id of ['content','schedule','settings']){
    const node=document.createElement('section');
    node.id=id;
    hosts[id]=node;
  }
  const manager=createConflictManager({hosts,section:()=>document.createElement('section'),openConflicts:()=>assert.fail()});
  await wait();
  assert.deepEqual(pointCalls,[]);
  assert.equal('points' in hosts,false);
  assert.equal('points' in manager,false);
  const contentText=hosts.content.all.map(c=>c.textContent).filter(Boolean).join(' ');
  assert.match(contentText,/正文冲突/);
  assert.match(contentText,/卡片内容冲突/);
  assert.doesNotMatch(contentText,/阅读点|point-1/);
  assert.equal(hosts.schedule.all.some(c=>typeof c.textContent==='string'&&/阅读点/.test(c.textContent)),false);
  assert.equal(hosts.settings.all.some(c=>typeof c.textContent==='string'&&/阅读点/.test(c.textContent)),false);
});

test('同步管理窗口与冲突面板按 9.6 固定四栏（结构独立为第二类），不再渲染阅读点入口、计数与宿主',async()=>{
  const html=fs.readFileSync(path.join(root,'src/ui/sync.html'),'utf8');
  assert.doesNotMatch(html,/conflictPointsHost|id="pointIssues"|pointIssuesHint|data-tab="points"|conflictPanelPoints|point-issues-row/);
  assert.match(html,/<div class="tabs" id="conflictTabs" role="tablist">\s*<button type="button" role="tab" id="conflictTabContent"[^>]*><\/button>\s*<button type="button" role="tab" id="conflictTabStructure"[^>]*><\/button>\s*<button type="button" role="tab" id="conflictTabSchedule"[^>]*><\/button>\s*<button type="button" role="tab" id="conflictTabSettings"[^>]*><\/button>/);
  assert.match(html,/<div role="tabpanel" data-panel="content" id="conflictPanelContent"><\/div>\s*<div role="tabpanel" data-panel="structure" id="conflictPanelStructure" hidden><\/div>\s*<div role="tabpanel" data-panel="schedule" id="conflictPanelSchedule" hidden><\/div>\s*<div role="tabpanel" data-panel="settings" id="conflictPanelSettings" hidden><\/div>/);
  const overview=fs.readFileSync(path.join(root,'src/ui/preferences/sync-overview/index.ts'),'utf8');
  assert.doesNotMatch(overview,/conflictPointsHost|pointIssues|bindPointIssueEntry|阅读点/);
  // 四类计数固定按序传递，结构独立于内容；资料库行「查看冲突 (N)」非零标 kn-conflict-count-positive，未知显示 —。
  assert.match(overview,/conflictTabContent[\s\S]*conflictTabStructure[\s\S]*conflictTabSchedule[\s\S]*conflictTabSettings/);
  assert.match(overview,/t\('卡片内容冲突'\)/);
  assert.match(overview,/t\('结构冲突'\)/);
  assert.match(overview,/t\('排程冲突'\)/);
  assert.match(overview,/t\('设置冲突'\)/);
  assert.match(overview,/structure:\s*el\('conflictPanelStructure'\)/);
  assert.match(overview,/kn-conflict-count-positive/);
  assert.match(overview,/'—'/);
  const {createConflictManager,setLocale}=await api;
  for(const language of ['zh-CN','en']){
    setLocale(language);
    window.reading={
      syncClearRatings:async()=>[],
      syncConflicts:async()=>({count:1,items:[{nodeId:'card-1',kind:'content',versions:[{id:'v1',value:{title:'Card'}}]}]}),
      syncConflictHistory:async()=>({content:[],schedule:[]}),
    };
    const manager=createConflictManager({section:()=>document.createElement('section'),openConflicts:()=>assert.fail()});
    await wait();
    assert.ok(!manager.section.hidden);
    const text=manager.section.all.map(c=>c.textContent).filter(Boolean).join(' ');
    assert.match(text,/Card/);
    assert.doesNotMatch(text,/阅读点|point-1/);
    if(language==='en')assert.doesNotMatch(text,/[\u3400-\u9fff]/u);
  }
});

test('四类冲突按对象去重：设置按全局与各牌组、排程与内容按卡、结构按分区且旧记录只属待办',async()=>{
  const {countConflictItems,groupStructureSections,splitConflictItems,structureSectionOf,conflictCountSpan,setLocale}=await api;
  const legacy={nodeId:'x',kind:'structure',reason:'structure',title:'',ids:[],headId:'h',canKeepLocal:true};
  assert.equal(structureSectionOf(legacy),'todo');
  assert.equal(structureSectionOf({...legacy,partition:'system'}),'system');
  assert.equal(structureSectionOf({...legacy,section:'memory'}),'memory');
  assert.equal(structureSectionOf({...legacy,section:'unknown'}),'todo');
  const sections=groupStructureSections([legacy,{...legacy,nodeId:'y',partition:'system'},{...legacy,nodeId:'z',partition:'other'}]);
  assert.deepEqual(sections.map(section=>[section.id,section.items.map(item=>item.nodeId)]),[['todo',['x','z']],['system',['y']],['memory',[]]]);
  const split=splitConflictItems([{nodeId:'c',kind:'content',versions:[]},legacy,{kind:'schedule',file:'f',nodeId:'c'}]);
  assert.deepEqual([split.content.length,split.structure.length,split.schedule.length],[1,1,1]);
  // 结构按分区去重（旧记录只属待办，多条仍计 1 个），内容与排程按卡，设置按全局整套与各牌组。
  assert.deepEqual(countConflictItems([
    {nodeId:'a',kind:'content',versions:[]},{nodeId:'a',kind:'content',versions:[]},{nodeId:'b',kind:'content',versions:[]},
    legacy,{...legacy,nodeId:'y',partition:'system'},{...legacy,nodeId:'z',partition:'system'},{...legacy,nodeId:'w',partition:'system'},
    {kind:'schedule',file:'f1',nodeId:'a'},{kind:'schedule',file:'f2',nodeId:'a'},{kind:'schedule',file:'f3',nodeId:'b'},
  ],[
    {key:'dailyLimit',local:{key:'dailyLimit'}},{key:'retention',local:{key:'retention'}},
    {key:'deckOverrides:d1',local:{key:'deckOverrides:d1'}},{key:'deckOverrides:d1',local:{key:'deckOverrides:d1'}},
    {key:'deckOverrides:d2',local:{key:'deckOverrides:d2'}},
  ]),{content:2,structure:2,schedule:2,settings:3});
  setLocale('zh-CN');
  const positive=conflictCountSpan(3);
  assert.equal(positive.textContent,'3');
  assert.equal(positive.className,'kn-conflict-count-positive');
  const zero=conflictCountSpan(0);
  assert.equal(zero.textContent,'0');
  assert.equal(zero.className,'');
  const unknown=conflictCountSpan(undefined);
  assert.equal(unknown.textContent,'—');
  assert.equal(unknown.className,'');
  assert.equal(conflictCountSpan(Number.NaN).textContent,'—');
});

test('冲突面板传递四类计数并保持刷新；点击待办/体系/记忆区才展示对应数据，旧结构记录只列在待办',async()=>{
  const {createConflictManager,setLocale}=await api;
  setLocale('zh-CN');
  const counts=[],opened=[];
  const hosts={onCounts:snapshot=>counts.push(snapshot)};
  for(const id of ['content','structure','schedule','settings']){
    const node=document.createElement('section');node.id=id;hosts[id]=node;
  }
  let settings=[
    {key:'dailyLimit',choiceKey:'peer-limit',peer:'平板',local:{key:'dailyLimit',value:25,updatedAt:1},remote:{value:32,updatedAt:2}},
    {key:'dailyLimit',choiceKey:'phone-limit',peer:'手机',local:{key:'dailyLimit',value:25,updatedAt:1},remote:{value:30,updatedAt:3}},
    {key:'deckOverrides:deck-a',peer:'平板',local:{key:'deckOverrides:deck-a',value:{}},remote:{value:{}}},
    {key:'deckOverrides:deck-a',peer:'手机',local:{key:'deckOverrides:deck-a',value:{}},remote:{value:{}}},
    {key:'deckOverrides:deck-b',peer:'平板',local:{key:'deckOverrides:deck-b',value:{}},remote:{value:{}}},
  ];
  const items=[
    {nodeId:'card-1',kind:'content',versions:[{id:'v1',value:{title:'正文冲突'}}]},
    {nodeId:'card-1',kind:'content',versions:[{id:'v2',value:{title:'同一卡片另一分支'}}]},
    ...['a','b'].map(file=>({file,kind:'schedule',nodeId:'card-1',selectable:true,detail:{local:{kind:'reading'}}})),
    {file:'c',kind:'schedule',nodeId:'card-2',selectable:true,detail:{local:{kind:'review'}}},
    {nodeId:'legacy-1',kind:'structure',reason:'structure',title:'旧结构甲',ids:[],headId:'h1',canKeepLocal:true},
    {nodeId:'legacy-2',kind:'structure',reason:'children',title:'旧结构乙',ids:['kid'],headId:'h2',canKeepLocal:true},
  ];
  const manager=createConflictManager({hosts,section:()=>hosts.content,openConflicts:id=>opened.push(id),controls:{
    syncClearRatings:async()=>[],
    syncConflicts:async()=>({count:0,items:items.slice()}),
    syncConflictHistory:async()=>({content:[],schedule:[]}),
    syncResolveConflict:async()=>{},
    syncSettingsConflicts:async()=>settings.slice(),
    syncResolveSettingsConflict:async key=>{const target=settings.find(item=>(item.choiceKey??item.key)===key);settings=settings.filter(item=>item.key!==target.key)},
  }});
  await wait();await wait();
  assert.deepEqual(counts.at(-1),{content:1,structure:1,schedule:2,settings:3});
  const structureButtons=()=>hosts.structure.all.filter(node=>node.tag==='button');
  const sectionButton=label=>{
    const button=structureButtons().find(node=>node.textContent===label);
    assert.ok(button,label);
    return button;
  };
  assert.deepEqual(structureButtons().map(node=>node.textContent),['待办区 → 待办树','体系区 → 体系树','记忆区 → 记忆树']);
  // 未点击分区前不展示任何分区的记录，也不伪造整树预览或整对象裁决按钮。
  assert.doesNotMatch(hosts.structure.text,/旧结构甲|旧结构乙/);
  assert.doesNotMatch(hosts.structure.text,/保留原本结构|采用此版本|整树/);
  sectionButton('待办区 → 待办树').onclick();
  assert.match(hosts.structure.text,/旧结构甲/);
  assert.match(hosts.structure.text,/旧结构乙/);
  const handle=structureButtons().find(node=>node.textContent==='处理');
  handle.onclick({stopPropagation(){}});
  assert.deepEqual(opened,['legacy-1']);
  // 切换到体系区 / 记忆区只展示该分区自己的数据，不夹带待办记录。
  for(const label of ['体系区 → 体系树','记忆区 → 记忆树']){
    sectionButton(label).onclick();
    assert.doesNotMatch(hosts.structure.text,/旧结构甲|旧结构乙/);
    assert.match(hosts.structure.text,/没有待处理的结构冲突/);
  }
  // 裁决设置后按对象重新计数并刷新：全局整套解决后只剩两个牌组对象。
  const resolve=hosts.settings.all.find(node=>node.tag==='button'&&node.textContent==='采用对端');
  resolve.onclick();
  await wait();await wait();
  assert.deepEqual(counts.at(-1),{content:1,structure:1,schedule:2,settings:2});
  assert.match(hosts.settings.text,/设置冲突 · 2 项/);
  assert.ok(manager.section);
});
