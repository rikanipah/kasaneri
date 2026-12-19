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
