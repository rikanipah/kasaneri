const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createZoneTreeAdapter}=require('../dist/storage-test.cjs');

function fixture(zone){
  const calls=[];
  const events=[];
  const request=async(action,payload)=>{
    calls.push([action,payload]);
    return action==='reviewDeckCounts'?{'review-deck:default':{new:2}}:
      action==='systemFolderCounts'?{'system-folder:default':3}:null;
  };
  const adapter=createZoneTreeAdapter(zone,{request,changed:async id=>events.push(id)});
  return {adapter,calls,events};
}

test('zone-tree routes keep projections, searches and counts separate',async()=>{
  for(const [zone,kind,id] of [['review','cloze','review-deck:default'],['system','material','system-folder:default']]){
    const {adapter,calls}=fixture(zone);
    assert.equal(adapter.pinnedRootId,id);
    await adapter.request('children',{parentId:id,limit:250,types:['topic']});
    await adapter.request('directoryBranches',{types:['topic']});
    await adapter.request('directoryPath',{id});
    await adapter.search('@Z 同名');
    const counts=await adapter.counts();
    assert.deepEqual(calls.map(([action])=>action),
      ['zoneChildren','zoneBranches','zonePath','search',...(zone==='review'?['reviewDeckCounts']:[])]);
    assert.equal(calls[0][1].zone,zone);
    assert.equal(calls[0][1].parentId,id);
    assert.equal(calls[0][1].types,undefined);
    assert.deepEqual(calls[3][1],{query:'@Z 同名',kind});
    if(zone==='review')assert.equal(counts[id].new,2);
    else assert.deepEqual(counts,{});
  }
});

test('zone-tree card moves use classification only and guard pinned or mixed moves',async()=>{
  const {adapter,calls,events}=fixture('review');
  const pinned={id:adapter.pinnedRootId,kind:'folder'};
  const card={id:'test-card',kind:'cloze'};
  await adapter.move([pinned],null);
  await adapter.move([card,pinned],'review-deck:other');
  await adapter.move([card],null);
  assert.deepEqual(calls,[]);
  await adapter.move([card],pinned.id,'peer',true);
  assert.deepEqual(calls,[['zoneMoveCards',{zone:'review',cardIds:[card.id],containerId:pinned.id,peerId:'peer',after:true}]]);
  assert.deepEqual(events,[card.id]);
});

test('only review tree branch continuations opt into a larger page',async()=>{
  const cursor={position:1,id:'card'};
  for(const [zone,parentId,after,limit,expected] of [
    ['review','deck',null,250,250],
    ['review',null,cursor,250,250],
    ['system','folder',cursor,250,250],
    ['review','deck',cursor,37,37],
    ['review','deck',cursor,250,2048],
  ]){
    const {adapter,calls}=fixture(zone);
    await adapter.request('children',{parentId,cursor:after,limit});
    const [[action,body]]=calls;
    assert.equal(action,'zoneChildren');
    assert.equal(body.zone,zone);
    assert.equal(body.parentId,parentId);
    assert.deepEqual(body.cursor,after);
    assert.equal(body.limit,expected);
    assert.equal(body.reviewTreeContinuation,expected===2048?true:undefined);
  }
});

test('三区目录菜单按目标创建，复习检测卡只聚焦待办',async t=>{
  const menu={children:[],replaceChildren(){this.children=[]},append(b){this.children.push(b)}};
  const old=global.document;
  t.after(()=>{if(old)global.document=old;else delete global.document});
  global.document={getElementById:()=>menu,createElement:()=>({dataset:{},setAttribute(){},classList:{add(){}}})};
  for(const zone of ['review','system']){
    const calls=[];
    const adapter=createZoneTreeAdapter(zone,{positionMenu(){},createCard:id=>calls.push(id),focusTodoCard(){},focusSystemCard(){}});
    const folder={id:'folder1',kind:'folder'};
    adapter.context(folder,[folder],{});
    menu.children.find(b=>b.dataset.action===(zone==='review'?'新建检测卡':'新建提取卡片')).onclick();
    assert.deepEqual(calls,['folder1']);
    const card={id:'x',kind:zone==='review'?'cloze':'material'};
    adapter.context(card,[card],{});
    menu.children.find(b=>b.dataset.action==='聚焦…').onclick();
    assert.deepEqual(menu.children.map(b=>b.dataset.action),['在待办区聚焦']);
  }
});

function zoneHarness(zone,ask=async()=>null){
  const calls=[],events=[],asked=[],tasks=[];
  const adapter=createZoneTreeAdapter(zone,{
    request:async(action,payload)=>{calls.push([action,payload]);return null;},
    enqueue:action=>{const task=action();tasks.push(task);return task;},
    ask:async(...args)=>{asked.push(args);return ask(...args);},
    changed:async id=>{events.push(id);},
    positionMenu(){},openDeckSettings:async()=>{},openCardInfo:async()=>{},
    createCard:async()=>{},focusTodoCard:async()=>{},
  });
  const flush=async()=>{while(tasks.length)await Promise.all(tasks.splice(0));};
  return {adapter,calls,events,asked,flush};
}

function withMenu(t){
  const menu={children:[],hidden:false,replaceChildren(){this.children=[];},append(button){this.children.push(button);}};
  const old=global.document;
  t.after(()=>{if(old)global.document=old;else delete global.document;});
  global.document={
    getElementById:()=>menu,
    createElement:()=>({dataset:{},setAttribute(){},classList:{add(){}},onclick:null}),
  };
  return menu;
}

test('复习与体系置顶根菜单隐藏改名、移动和取消分类，普通容器保留',async t=>{
  const menu=withMenu(t);
  const hidden=['重命名','移至…','取消分类','取消所有分类'];
  for(const zone of ['review','system']){
    const {adapter}=zoneHarness(zone);
    const pinned={id:adapter.pinnedRootId,kind:'folder',title:'默认'};
    adapter.context(pinned,[pinned],{});
    const pinnedActions=menu.children.map(b=>b.dataset.action);
    for(const action of hidden)assert.ok(!pinnedActions.includes(action),`${zone} pinned root hides ${action}`);
    assert.ok(pinnedActions.includes(zone==='review'?'新建子牌组':'新建子文件夹'));

    const folder={id:'folder1',kind:'folder',title:'普通容器'};
    adapter.context(folder,[folder],{});
    const folderActions=menu.children.map(b=>b.dataset.action);
    for(const action of hidden)assert.ok(folderActions.includes(action),`${zone} ordinary folder keeps ${action}`);
  }
});

test('置顶根直接 rename 不弹窗不写入，普通容器可改名',async()=>{
  for(const zone of ['review','system']){
    const pinnedHarness=zoneHarness(zone,async()=>'不应出现');
    const pinned={id:pinnedHarness.adapter.pinnedRootId,kind:'folder',title:'默认'};
    await pinnedHarness.adapter.rename(pinned);
    await pinnedHarness.flush();
    assert.equal(pinnedHarness.asked.length,0);
    assert.deepEqual(pinnedHarness.calls,[]);
    assert.deepEqual(pinnedHarness.events,[]);

    const normalHarness=zoneHarness(zone,async()=>'新名称');
    const folder={id:'folder1',kind:'folder',title:'旧名称'};
    await normalHarness.adapter.rename(folder);
    await normalHarness.flush();
    assert.equal(normalHarness.asked.length,1);
    assert.deepEqual(normalHarness.calls,[['zoneRenameContainer',{id:'folder1',title:'新名称',zone}]]);
    assert.deepEqual(normalHarness.events,['folder1']);
  }
});

test('置顶根不可移动，普通容器可移动到目标下',async()=>{
  for(const zone of ['review','system']){
    const pinnedHarness=zoneHarness(zone);
    const pinned={id:pinnedHarness.adapter.pinnedRootId,kind:'folder',title:'默认'};
    await pinnedHarness.adapter.move([pinned],'folder1');
    await pinnedHarness.adapter.move([pinned],null);
    await pinnedHarness.flush();
    assert.deepEqual(pinnedHarness.calls,[]);
    assert.deepEqual(pinnedHarness.events,[]);

    const normalHarness=zoneHarness(zone);
    const folder={id:'folder2',kind:'folder',title:'普通容器'};
    await normalHarness.adapter.move([folder],'folder1');
    await normalHarness.flush();
    assert.deepEqual(normalHarness.calls,[
      ['zoneMoveContainer',{id:'folder2',parentId:'folder1',peerId:undefined,after:false,zone}],
    ]);
    assert.deepEqual(normalHarness.events,['folder2']);
  }
});

test('普通容器菜单取消分类与取消所有分类走确认和移除请求',async t=>{
  const menu=withMenu(t);
  for(const zone of ['review','system']){
    for(const [action,single] of [['取消分类',true],['取消所有分类',false]]){
      const harness=zoneHarness(zone,async()=>'确认');
      const folder={id:'folder1',kind:'folder',title:'普通容器'};
      harness.adapter.context(folder,[folder],{});
      menu.children.find(b=>b.dataset.action===action).onclick();
      await harness.flush();
      assert.equal(harness.asked.length,1);
      assert.deepEqual(harness.calls,[['zoneRemoveContainer',{id:'folder1',single,zone}]]);
    }
  }
});
