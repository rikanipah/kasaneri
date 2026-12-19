const {test}=require('node:test');
const assert=require('node:assert/strict');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {randomUUID}=require('node:crypto');
const {mkdtempSync,rmSync}=require('node:fs');
const {openLibraryV48,StudyService,ContentJournal,collectSyncOps,collectSyncIds,applySyncOps,
  collectClearMarkers,applyClearMarkers,createEventIndexReader,eventIdsDigest,replayPendingSyncOps}=require('../dist/storage-test.cjs');

async function pair(t){
  const root=mkdtempSync(join(tmpdir(),'priority-facts-')),dbs=[];
  t.after(()=>{for(const db of dbs)db.close();rmSync(root,{recursive:true,force:true});});
  let now=Date.now()-60000;
  async function open(name){
    const db=(await openLibraryV48(join(root,name),join(root,'bak'),now)).repository;
    dbs.push(db);
    const s=await StudyService.create(db,()=>now);
    const journal=new ContentJournal(db);
    const index=createEventIndexReader(db);
    index.digest(true);
    return {db,s,journal,index};
  }
  const a=await open('A'),b=await open('B');
  const parentId=a.db.create({kind:'folder',title:'资料'}).node.id;
  const id=a.db.create({kind:'topic',parentId,title:'样本',content:'独立正文'}).node.id;
  await a.s.hierarchyChanged();
  a.s.register(id);
  async function content(){
    b.journal.receive(a.journal.captureDirty());
    for(const {nodeId,result} of b.journal.applyPending()){
      assert.equal(result.status,'applied');
      b.s.register(nodeId);
    }
    await b.s.hierarchyChanged();
  }
  const ops=p=>{
    const ids=collectSyncIds(p.db,true);
    assert.equal(p.index.digest(true),eventIdsDigest(ids));
    return collectSyncOps(p.db,ids).filter(op=>op.nodeId===id);
  };
  const history=p=>p.s.cardInfo({id,category:'operation'}).history;
  function change(eventId,expected,value,undo=false){
    now+=100;
    a.s.setPriority(id,value,undefined,{eventId,expected,undo});
  }
  return {a,b,id,content,history,ops,change};
}

test('优先度事件只读展示，原值和本机撤销资格不外传，重复收发和清除不复活',async t=>{
  const {a,b,id,content,history,ops,change}=await pair(t);
  await content();
  const first=randomUUID(),second=randomUUID();
  for(const [i,step] of [[first,5,8],[second,8,5],[second,5,8,true],[first,8,5,true]].entries()){
    change(...step);
    await content();
    const events=ops(a);
    assert.equal(events.length,i+1);
    const latest=events.at(-1);
    assert.equal(latest.beforeState,'{}');
    assert.equal(latest.afterState,'{}');
    assert.deepEqual(JSON.parse(latest.details),{action:step[3]?'priorityUndo':'priority',historyId:step[0]});
    assert.ok(!collectSyncIds(a.db,false).includes(latest.id));
    const before=b.db.query('SELECT * FROM reading_state WHERE node_id=?').get(id);
    assert.equal(applySyncOps(b.db,events).applied,1);
    assert.deepEqual(b.db.query('SELECT * FROM reading_state WHERE node_id=?').get(id),before);
    assert.equal(b.db.getNode(id).priority,step[2]);
    assert.deepEqual(history(b),history(a));
    assert.deepEqual(ops(b),events);
    assert.equal(applySyncOps(a.db,ops(b)).applied,0);
    if(!step[3])assert.throws(()=>b.s.setPriority(id,step[1],undefined,{eventId:step[0],expected:step[2],undo:true}));
    assert.equal(b.db.query("SELECT COUNT(*) AS n FROM study_operations WHERE session_id='card-history-v1'").get().n,0);
  }
  const old=ops(a);
  assert.equal(old.length,4);
  assert.ok(history(b).every(item=>item.undone));
  a.s.clearMemoryHistory(id);
  assert.equal(applyClearMarkers(b.db,collectClearMarkers(a.db)).applied,1);
  assert.equal(applySyncOps(b.db,old).applied,0);
  assert.deepEqual(ops(b),[]);
  assert.deepEqual(history(b),history(a));
});

test('优先度撤销先于正文和原操作到达，错误身份和额外字段不改历史',async t=>{
  const {a,b,id,content,history,ops,change}=await pair(t);
  const key=randomUUID();
  change(key,5,9);
  change(key,9,5,true);
  const [original,undo]=ops(a);
  assert.equal(applySyncOps(b.db,[undo]).deferred,1);
  await content();
  replayPendingSyncOps(b.db);
  assert.deepEqual(history(b),[]);
  for(const tampered of [
    {...original,details:JSON.stringify({action:'priority',historyId:randomUUID()})},
    {...original,afterState:'{"priority":9}'},
    {...original,details:JSON.stringify({...JSON.parse(original.details),before:5})},
    {...original,action:'priorityUndo'}
  ])assert.equal(applySyncOps(b.db,[tampered]).applied,0);
  assert.deepEqual(history(b),[]);
  assert.equal(applySyncOps(b.db,[original]).applied,1);
  assert.deepEqual(history(b),history(a));
  assert.equal(history(b)[0].undone,true);
  assert.equal(b.db.getNode(id).priority,5);
  assert.equal(applySyncOps(b.db,[original,undo]).applied,0);
});

test('归零使用操作端默认值，旧凭据仍按 5，接收端设置保持独立',async t=>{
  const {a,b,id,content,history}=await pair(t);
  await content();
  for(const [peer,defaultPriority] of [[a,8],[b,3]]){
    const {settings,shortcuts}=peer.s.config();
    await peer.s.saveConfig({settings:{...settings,defaultPriority},shortcuts});
  }
  a.s.clearMemoryHistory(id);
  assert.equal(a.db.getNode(id).priority,8);
  const markers=collectClearMarkers(a.db);
  assert.equal(markers[0].resetPriority,8);
  assert.equal(applyClearMarkers(b.db,markers).applied,1);
  assert.equal(b.db.getNode(id).priority,8);
  assert.equal(b.s.config().settings.defaultPriority,3);
  assert.deepEqual(history(a),history(b));
  assert.equal(history(a).length,1);
  const {settings,shortcuts}=a.s.config();
  await a.s.saveConfig({settings:{...settings,defaultPriority:5},shortcuts});
  a.s.clearMemoryHistory(id);
  const legacy=collectClearMarkers(a.db);
  assert.equal(Object.hasOwn(legacy[0],'resetPriority'),false);
  assert.equal(applyClearMarkers(b.db,legacy).applied,1);
  assert.equal(b.db.getNode(id).priority,5);
});
