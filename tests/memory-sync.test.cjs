// 记忆区同步（关联 + 先修）：两端交换事件后收敛、幂等、后写胜、删除也带过去
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,rmSync}=require('node:fs'),os=require('node:os');
const {join}=require('node:path');
const {once}=require('node:events');
const {Repository,ContentJournal,makeContentVersion,CardRelations,CardDependencies,collectSyncIds,collectSyncOps,applySyncOps,collectMemoryGarbage,recordMemoryEvent,createEventIndexReader,eventBucketDigests,eventBucketDifference,createSyncHttpServer,createSyncRequestVerifier,syncPeerPost}=require('../dist/storage-test.cjs');

function repo(){return new Repository(mkdtempSync(join(os.tmpdir(),'memory-sync-')));}
function seed(db){
  const folder=db.create({kind:'folder',title:'牌组'}).node;
  const a=db.create({kind:'cloze',parentId:folder.id,title:'卡 A'}).node;
  const b=db.create({kind:'cloze',parentId:folder.id,title:'卡 B'}).node;
  const c=db.create({kind:'cloze',parentId:folder.id,title:'卡 C'}).node;
  return {folder,a,b,c};
}
function copy(db,ids){
  const rows=ids.map(id=>db.getNode(id)).map(node=>({...node,anchor:node.anchor??null}));
  return rows;
}
function importInto(target,nodes){
  target.importData(nodes.map(node=>({
    id:node.id,parentId:node.parentId,sourceId:node.sourceId??null,kind:node.kind,title:node.title,
    content:node.content??'',answer:node.answer??'',anchor:null,position:0,
  })),'memory-sync-test');
}
const relations=db=>db.query('SELECT parent_id AS parentId,child_id AS childId,kind FROM card_relations ORDER BY parentId,childId,kind')
  .all().map(row=>({parentId:row.parentId,childId:row.childId,kind:row.kind}));
const prerequisites=db=>db.query('SELECT prerequisite_id AS p,dependent_id AS d,mode,origin FROM card_dependency_overrides ORDER BY p,d')
  .all().map(row=>({p:row.p,d:row.d,mode:row.mode,origin:row.origin}));
const sync=(from,to)=>{const ids=collectSyncIds(from,true);const ops=collectSyncOps(from,ids);return applySyncOps(to,ops);};

test('关系事件只在端点彻底清除时生成可撤销回执',()=>{
  const a=repo(),b=repo();
  try{
    const cards=seed(a);
    const {folder,a:parent,b:child,c:late}=cards;
    importInto(b,[folder,parent,child]);
    b.remove(child.id,'branch');
    b.trashPurge(child.id);
    const relation=new CardRelations(a);
    assert.equal(relation.addRelated(parent.id,child.id,'child'),true);
    assert.equal(relation.addRelated(parent.id,late.id,'child'),true);
    const ops=collectSyncOps(a,collectSyncIds(a,true));
    const purged=ops.find(op=>JSON.parse(op.afterState).b===child.id||JSON.parse(op.afterState).a===child.id);
    const waiting=ops.find(op=>op.id!==purged.id);
    const reader=createEventIndexReader(b);
    applySyncOps(b,ops);
    assert.deepEqual(reader.listing(true,true).retiredIds,[purged.id]);
    assert.deepEqual(relations(b),[]);
    b.writeSyncedNode({...child,folderId:folder.id},null);
    b.writeSyncedNode({...late,folderId:folder.id},null);
    assert.deepEqual(reader.listing(true,true).retiredIds,[]);
    assert.equal(applySyncOps(b,[purged,waiting]).applied,2);
    assert.equal(relations(b).length,2);

    const tombstoneOnly=a.create({kind:'topic',parentId:folder.id,title:'仅墓碑'}).node;
    const gone=makeContentVersion(tombstoneOnly.id,[],null);
    const journal=new ContentJournal(b);
    journal.receive([gone]);
    assert.equal(journal.apply(tombstoneOnly.id).status,'applied');
    assert.equal(relation.addRelated(parent.id,tombstoneOnly.id,'child'),true);
    const fresh=collectSyncOps(a,collectSyncIds(a,true)).find(op=>op.id!==purged.id&&op.id!==waiting.id);
    assert.equal(applySyncOps(b,[fresh]).skipped,1);
    assert.deepEqual(reader.listing(true,true).retiredIds,[fresh.id]);
  }finally{a.close();b.close();}
});

test('顶层同级事件双向显示、跨库同步并可撤回',()=>{
  const source=repo(),destination=repo();
  try{
    const {folder,a,b}=seed(source);
    importInto(destination,copy(source,[folder.id,a.id,b.id]));
    const left=new CardRelations(source),right=new CardRelations(destination);
    const move=left.dropMemorySibling(a.id,b.id);
    const event=collectSyncOps(source,collectSyncIds(source,true)).find(op=>op.kind==='memory');
    assert.equal(JSON.parse(event.afterState).scope,'sibling');
    sync(source,destination);
    assert.equal(right.tree(a.id).rows.find(row=>row.id===b.id).role,'sibling');
    assert.equal(right.tree(b.id).rows.find(row=>row.id===a.id).role,'sibling');
    left.restoreMemoryEdges(move.before,move.after);
    sync(source,destination);
    assert.equal(right.tree(a.id).rows.some(row=>row.id===b.id),false);
  }finally{
    source.close();destination.close();
    rmSync(source.dataDir,{recursive:true,force:true});
    rmSync(destination.dataDir,{recursive:true,force:true});
  }
});

test('记忆事件可回收：只留每对关系的最后一条，保留期内的不动',()=>{
  const a=repo();
  try{
    const cards=seed(a);
    const relA=new CardRelations(a),dependencies=new CardDependencies(a);
    const old=Date.now()-200*86400000;
    // 直接造三条旧事件（同一对先修：加 → 取消 → 再加）
    recordMemoryEvent(a,{scope:'prerequisite',a:cards.a.id,b:cards.c.id,state:'on',payload:{mode:'require',origin:'tree'}},old);
    recordMemoryEvent(a,{scope:'prerequisite',a:cards.a.id,b:cards.c.id,state:'on',payload:{mode:'ignore',origin:'manual'}},old+1000);
    recordMemoryEvent(a,{scope:'prerequisite',a:cards.a.id,b:cards.c.id,state:'on',payload:{mode:'require',origin:'tree'}},old+2000);
    // 一对新事件（保留期内）
    relA.addRelated(cards.a.id,cards.b.id);
    const before=a.query('SELECT count(*) AS n FROM memory_events').get().n;
    assert.equal(before,4);
    const removed=collectMemoryGarbage(a,Date.now(),90*86400000);
    assert.equal(removed,2,'两条被盖住的旧事件应回收');
    const left=a.query('SELECT scope,state,payload FROM memory_events ORDER BY scope').all();
    assert.equal(left.length,2);
    assert.equal(left.filter(row=>row.scope==='prerequisite').length,1);
    assert.equal(left.filter(row=>row.scope==='relation').length,1);
    // 再跑一次没有可删的
    assert.equal(collectMemoryGarbage(a,Date.now(),90*86400000),0);
    assert.equal(dependencies.list(cards.a.id).length,0);
  }finally{a.close();}
});

test('关联与先修会同步过去：交换事件后两端一致，重复应用幂等',()=>{
  const a=repo(),b=repo();
  try{
    const cards=seed(a);importInto(b,copy(a,[cards.folder.id,cards.a.id,cards.b.id,cards.c.id]));
    const relA=new CardRelations(a);
    relA.addRelated(cards.a.id,cards.b.id);
    relA.addMemoryChild(cards.a.id,cards.c.id,false);   // 记忆树父子（不是先修）
    // 先修只在手动加时出现
    new CardDependencies(a).setOverride(cards.a.id,cards.c.id,'require',null);

    assert.equal(relations(a).length,2);
    assert.deepEqual(prerequisites(a).map(row=>row.mode),['require']);

    const first=sync(a,b);
    assert.ok(first.applied>=3,`应至少应用 3 条记忆事件，实际 ${first.applied}`);
    assert.deepEqual(relations(b),relations(a));
    assert.deepEqual(prerequisites(b),prerequisites(a));

    const again=sync(a,b);
    assert.equal(again.applied,0);
    assert.deepEqual(relations(b),relations(a));
  }finally{a.close();b.close();}
});

test('取消先修（ignore）与删除关联也会同步过去：多次改动只认最后一条',()=>{
  const a=repo(),b=repo();
  try{
    const cards=seed(a);importInto(b,copy(a,[cards.folder.id,cards.a.id,cards.b.id,cards.c.id]));
    const relA=new CardRelations(a),dependencies=new CardDependencies(a);
    dependencies.setOverride(cards.a.id,cards.c.id,'require',null);   // 先修
    dependencies.setOverride(cards.a.id,cards.c.id,'ignore','require');   // 手动取消
    relA.addRelated(cards.a.id,cards.b.id);
    relA.remove(cards.a.id,{parentId:cards.a.id,childId:cards.b.id,kind:'related'});  // 加了又删

    sync(a,b);
    assert.deepEqual(prerequisites(b),[{p:cards.c.id,d:cards.a.id,mode:'ignore',origin:'manual'}]);
    assert.deepEqual(relations(b),[]);

    // 把对端的事件按乱序重放一遍：后写胜保证结果不变
    const ids=collectSyncIds(a,true);
    const ops=collectSyncOps(a,ids).reverse();
    applySyncOps(b,ops);
    assert.deepEqual(prerequisites(b),[{p:cards.c.id,d:cards.a.id,mode:'ignore',origin:'manual'}]);
    assert.deepEqual(relations(b),[]);
  }finally{a.close();b.close();}
});

test('对端先修变化也能推回来（双向）',()=>{
  const a=repo(),b=repo();
  try{
    const cards=seed(a);importInto(b,copy(a,[cards.folder.id,cards.a.id,cards.b.id,cards.c.id]));
    const relB=new CardRelations(b);
    relB.addRelated(cards.a.id,cards.c.id);
    sync(b,a);
    assert.deepEqual(relations(a),[{parentId:[cards.a.id,cards.c.id].sort()[0],childId:[cards.a.id,cards.c.id].sort()[1],kind:'related'}]);
    assert.equal(relations(a).length,1);
  }finally{a.close();b.close();}
});


test('转换高亮保留范围、目录位置和现有同向关系，并按两类边分别同步',()=>{
 const a=repo(),b=repo();
 try{
  const folder=a.create({kind:'folder',title:'目录'}).node;
  const root=a.create({kind:'topic',parentId:folder.id,title:'记忆父卡'}).node;
  const source=a.create({kind:'topic',parentId:folder.id,title:'来源',content:'选区第一段，后面第二段'}).node;
  const target=a.create({kind:'material',parentId:source.id,from:0,to:5,revision:source.revision}).node;
  const relationsA=new CardRelations(a);
  importInto(b,copy(a,[folder.id,root.id,source.id,target.id]));
  relationsA.addMemoryChild(root.id,source.id);
  const input={sourceId:source.id,targetId:target.id,section:'question',revision:source.revision};
  assert.equal(relationsA.convertHighlight({...input,relation:'sibling',directed:false}),true);
  assert.equal(a.getNode(target.id).parentId,source.id,'目录位置保持');
  assert.equal(a.getNode(target.id).anchor,null);
  const [result]=a.anchors(source.id);
  assert.equal(result.id,target.id);
  assert.deepEqual(result.anchor.ranges,target.anchor.ranges);
  assert.equal(result.anchor.quote,target.anchor.quote);
  assert.equal(result.anchor.highlight,'related');
  assert.equal(relationsA.convertHighlight({...input,relation:'sibling',directed:true}),false);
  assert.equal(relationsA.convertHighlight({...input,relation:'child',directed:true}),true);
  assert.equal(relationsA.convertHighlight({...input,relation:'child',directed:true}),false);
  assert.equal(relationsA.convertHighlight({...input,relation:'parent',directed:true}),true);
  const role=(db,from,to)=>new CardRelations(db).tree(from,'related').rows.find(row=>row.id===to)?.relatedRole;
  assert.equal(role(a,source.id,target.id),'parent');
  assert.equal(role(a,target.id,source.id),'child');
  assert.deepEqual(relationsA.memoryEdges([source.id,target.id]),[{parentId:root.id,childId:source.id}]);
  assert.ok(!relations(a).some(edge=>edge.kind==='memory'&&edge.parentId===source.id&&edge.childId===target.id));
  const ops=collectSyncOps(a,collectSyncIds(a,true));
  applySyncOps(b,[...ops].reverse());
  assert.deepEqual(relations(b),relations(a));
  assert.deepEqual(b.anchors(source.id),a.anchors(source.id));
  assert.equal(role(b,source.id,target.id),'parent');
  assert.equal(role(b,target.id,source.id),'child');
  assert.equal(a.removeHighlight({id:target.id,sourceId:source.id}),true);
  sync(a,b);
  assert.deepEqual(b.anchors(source.id),[]);
  assert.equal(role(b,source.id,target.id),'parent');
  assert.deepEqual(relations(b),relations(a));
 }finally{a.close();b.close();}
});

test('给直属祖先添加反向关联不会更改现有直属边',()=>{
 const db=repo();
 try{
  const folder=db.create({kind:'folder',title:'目录'}).node;
  const source=db.create({kind:'topic',parentId:folder.id,content:'来源文本'}).node;
  const middle=db.create({kind:'topic',parentId:folder.id,title:'中间'}).node;
  const child=db.create({kind:'material',parentId:source.id,from:0,to:4,revision:source.revision}).node;
  const service=new CardRelations(db);
  service.addMemoryChild(child.id,middle.id);
  service.addMemoryChild(middle.id,source.id);
  const before=relations(db);
  assert.equal(service.convertHighlight({sourceId:source.id,targetId:child.id,section:'question',
    revision:source.revision,relation:'child',directed:false}),true);
  assert.deepEqual(relations(db).filter(edge=>edge.kind==='memory'),before);
  assert.equal(db.anchors(source.id)[0].anchor.highlight,'related');
  assert.equal(service.tree(source.id,'related').rows.find(row=>row.id===child.id)?.relatedRole,'child');
 }finally{db.close();}
});

test('旧记忆事件乱序抵达后记为已接收，不覆盖新关系且下一轮无缺失',()=>{
 const a=repo(),b=repo();
 try{
  const cards=seed(a);importInto(b,copy(a,[cards.folder.id,cards.a.id,cards.b.id,cards.c.id]));
  const dependencies=new CardDependencies(a);
  dependencies.setOverride(cards.a.id,cards.c.id,'require',null);
  dependencies.setOverride(cards.a.id,cards.c.id,'ignore','require');
  const relation=new CardRelations(a);
  relation.addRelated(cards.a.id,cards.b.id);
  relation.remove(cards.a.id,{parentId:cards.a.id,childId:cards.b.id,kind:'related'});
  const ids=collectSyncIds(a,true),ops=collectSyncOps(a,ids).sort((x,y)=>y.reviewedAt-x.reviewedAt);
  applySyncOps(b,ops);
  assert.deepEqual(prerequisites(b),prerequisites(a));assert.deepEqual(relations(b),[]);
  const received=new Set(collectSyncIds(b,true));
  assert.deepEqual(ids.filter(id=>!received.has(id)),[],'旧事件也必须被记为已接收');
  assert.equal(applySyncOps(b,ops).applied,0);
  assert.equal(b.query('SELECT count(*) AS n FROM memory_events').get().n,ids.length);
 }finally{a.close();b.close();}
});

test('回收关系事件后重启仍避免新版对端重传，并兼容旧端',async()=>{
 const root=mkdtempSync(join(os.tmpdir(),'memory-gc-replay-'));
 let a,b,server;
 try{
  a=new Repository(join(root,'a'));b=new Repository(join(root,'b'));
  const {folder,a:card,b:other}=seed(a);
  importInto(b,copy(a,[folder.id,card.id,other.id]));
  const now=Date.now(),old=now-120*86400000;
  const [x,y]=[card.id,other.id].sort();
  const related={scope:'relation',a:x,b:y,state:'on',payload:{kind:'related'}};
  const prerequisite={scope:'prerequisite',a:x,b:y,state:'on',payload:{mode:'require',origin:'manual'}};
  recordMemoryEvent(b,related,old);
  recordMemoryEvent(b,{...related,state:'off'},old+1);
  recordMemoryEvent(b,prerequisite,old+2);
  recordMemoryEvent(b,{...prerequisite,payload:{...prerequisite.payload,mode:'ignore'}},old+3);
  sync(b,a);
  const latest=prerequisites(a);
  assert.deepEqual(latest.map(row=>row.mode),['ignore']);
  assert.deepEqual(relations(a),[]);
  // 从 schema 30 的库启动，迁移只新增回收编号表并保留事件与关系。
  a.db.exec('DROP TABLE retired_memory_events; PRAGMA user_version=30');
  a.close();a=new Repository(join(root,'a'));
  assert.equal(a.info().schemaVersion,42);
  assert.equal(collectSyncIds(a,true).length,4);
  assert.deepEqual(prerequisites(a),latest);

  a.db.exec("CREATE TEMP TRIGGER reject_receipt BEFORE INSERT ON retired_memory_events BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
  assert.throws(()=>collectMemoryGarbage(a,now),/fixture failure/);
  assert.equal(collectSyncIds(a,true).length,4);
  a.db.exec('DROP TRIGGER reject_receipt');
  assert.equal(collectMemoryGarbage(a,now),2);
  a.close();a=new Repository(join(root,'a'));

  const local=createEventIndexReader(a),remote=createEventIndexReader(b);
  const missing=remote.ids(true).filter(id=>!local.ids(true).includes(id));
  assert.equal(missing.length,2);
  assert.deepEqual(new Set(local.listing(true).retiredIds),new Set(missing));
  const secret='memory-gc-fixture';
  server=createSyncHttpServer({passphrase:()=>secret,verify:createSyncRequestVerifier(':memory:'),waitForDatabase:async()=>{},
   call:async(action,payload)=>{
    if(action==='syncIdsAll'){
     if(payload.digestOnly)return local.digest(true,payload.eventReceipts===1);
     return payload.eventReceipts===1?local.listing(true):local.ids(true);
    }
    if(action==='syncApplyOps')return applySyncOps(a,payload.ops);
    throw Error(action);
   },getVersion:()=> 'fixture',deviceId:'a',async promoteLegacyDecisions(){},async writeConflicts(){},onError(error){throw error;}});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const post=syncPeerPost('127.0.0.1:'+server.address().port,secret);
  assert.equal((await post('/sync/ping',{})).eventReceipts,1);
  for(let round=0;round<2;round++){
   const unchanged=await post('/sync/ids',{studyChanges:1,eventReceipts:1,requestBuckets:1,knownDigest:remote.digest(true,true)});
   assert.equal(unchanged.unchanged,true);
   assert.equal(unchanged.ids,undefined);
  }

  // 新设备只收到仍可抓取的记录。旧端收到只含可抓取事件的索引，送回的历史也不会重新落库。
  const fresh=await post('/sync/ids',{studyChanges:1,eventReceipts:1,knownBuckets:eventBucketDigests([])});
  assert.deepEqual(new Set(eventBucketDifference([],fresh).toFetch),new Set(local.ids(true)));
  assert.deepEqual((await post('/sync/ids',{studyChanges:1})).ids,local.ids(true));
  assert.equal((await post('/sync/push',{ops:collectSyncOps(b,missing)})).applied,0);
  assert.equal(collectMemoryGarbage(a,now),0);
  assert.deepEqual(prerequisites(a),latest);
  assert.deepEqual(relations(a),[]);

  // 近期新关系照常从保留旧历史的对端推送，且仅发送这一条。
  recordMemoryEvent(b,related,now);
  const remoteListing=remote.listing(true);
  const retry=await post('/sync/ids',{studyChanges:1,eventReceipts:1,requestBuckets:1,knownDigest:remote.digest(true,true)});
  assert.equal(retry.bucketRetry,true);
  const delta=await post('/sync/ids',{studyChanges:1,eventReceipts:1,knownBuckets:eventBucketDigests(remoteListing.ids)});
  const diff=eventBucketDifference(remoteListing.ids,delta,remoteListing.retiredIds);
  assert.equal(diff.toFetch.length,0);
  assert.equal(diff.toSend.length,1);
  assert.equal((await post('/sync/push',{ops:collectSyncOps(b,diff.toSend)})).applied,1);
  assert.equal(relations(a).length,1);
  assert.equal(local.digest(true,true),remote.digest(true,true));
 }finally{
  if(server)await new Promise(resolve=>server.close(resolve));
  a?.close();b?.close();rmSync(root,{recursive:true,force:true});
 }
});

test('prerequisite highlights on both source cards sync, and clearing one leaves the other',()=>{
 const left=repo(),right=repo();
 try{
  const {folder,a,b}=seed(left);
  for(const card of [a,b])left.save({id:card.id,revision:card.revision,content:'Selected text',answer:''});
  importInto(right,copy(left,[folder.id,a.id,b.id]));
  new CardRelations(left).addPrerequisite(a.id,b.id,'child');
  const set=(source,target,to)=>left.setDirectedHighlight({sourceId:source.id,targetId:target.id,
    revision:left.getNode(source.id).revision,from:0,to,section:'question',prerequisite:true});
  set(a,b,8);
  set(b,a,13);
  sync(left,right);
  const quote=(db,card)=>db.anchors(card.id)[0]?.anchor.quote;
  assert.equal(quote(right,a),'Selected');
  assert.equal(quote(right,b),'Selected text');
  left.removeHighlight({id:b.id,sourceId:a.id,prerequisite:true});
  sync(left,right);
  assert.equal(quote(right,a),undefined);
  assert.equal(quote(right,b),'Selected text');
  assert.deepEqual(prerequisites(right),prerequisites(left));
 }finally{
  left.close();right.close();
  rmSync(left.dataDir,{recursive:true,force:true});
  rmSync(right.dataDir,{recursive:true,force:true});
 }
});
