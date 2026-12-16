'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {tmpdir}=require('node:os');
const {join,resolve}=require('node:path');
const {mkdtempSync,rmSync}=require('node:fs');
const {Repository,StudyService,ContentJournal,openLibraryV48,collectSyncIds,collectSyncOps,applySyncOps}=
  require(resolve('dist/storage-test.cjs'));

async function setup(t) {
  const root=mkdtempSync(join(tmpdir(),'operation-ledger-'));
  const peers=[];
  let now=Date.now()-120*86400000;
  t.after(()=>{for(const p of peers)p.db.close();rmSync(root,{force:true,recursive:true});});
  for(const side of ['A','B']){
    const path=join(root,side);
    const peer={path,db:(await openLibraryV48(path,join(root,'backups'),now)).repository};
    peers.push(peer);
    await init(peer);
  }
  async function init(p){
    p.s=await StudyService.create(p.db,()=>now);
    p.j=new ContentJournal(p.db);
  }
  const [a,b]=peers;
  const folder=a.db.create({kind:'folder',title:'合成夹'}).node.id;
  await a.s.hierarchyChanged();
  const make=(kind='topic',parentId=folder)=>{
    const id=a.db.create({kind,parentId,title:'合成卡',content:'合成题',answer:kind==='cloze'?'合成答':''}).node.id;
    a.s.register(id);
    return id;
  };
  const sendContent=async()=>{
    const versions=a.j.captureDirty();
    b.j.receive(versions);
    for(const {nodeId,result} of b.j.applyPending()){
      assert.equal(result.status,'applied');
      b.s.register(nodeId);
    }
    await b.s.hierarchyChanged();
  };
  const exported=(src,id)=>collectSyncOps(src.db,collectSyncIds(src.db,true)).filter(op=>op.nodeId===id);
  async function restart(){
    for(const p of peers){p.db.close();p.db=new Repository(p.path);await init(p);}
  }
  return {a,b,make,sendContent,exported,restart,root,tick:()=>now+=1000};
}
const {mkdirSync}=require('node:fs');
const {resolveSyncConflict,storedScheduleConflicts,syncDecisionFor,syncDecisionDispute,isObsoleteConflict,archiveScheduleConflict,rememberScheduleConflict,createSyncService,collectSyncDecisions,applySyncDecisions}=require(resolve('dist/storage-test.cjs'));
function makePanel(p,dir,t){
 const dataDir=join(dir,'data'),stateDir=join(dir,'state');
 mkdirSync(dataDir,{recursive:true});mkdirSync(stateDir,{recursive:true});
 const call=async(action,x)=>{
  const db=p.db;
  switch(action){
   case 'syncConflictRecords':return storedScheduleConflicts(db).filter(r=>x?.includeArchived||!r.archived||syncDecisionDispute(db,r.detail));
   case 'syncConflictResolutions':return Object.fromEntries(x.items.map(i=>[i.file,{resolution:syncDecisionFor(db,i.detail),dispute:syncDecisionDispute(db,i.detail)}]));
   case 'syncConflictObsolete':return isObsoleteConflict(db,x.conflict);
   case 'syncResolveConflict':return resolveSyncConflict(db,x.file,x.conflict,x.choice);
   case 'syncRememberConflict':return rememberScheduleConflict(db,x.detail,x.peer,x.file);
   case 'syncArchiveConflict':return archiveScheduleConflict(db,x.file,x.reason);
   default:throw Error('unexpected action '+action);
  }
 };
 const service=createSyncService({call,waitForDatabase:async()=>{},isDatabaseRunning:()=>true,isMainWindow:()=>true,
 isEditingElsewhere:()=>false,dataDir,stateDir,getVersion:()=> 'test',writeLog:()=>{}});
 t.after(()=>service.stopDiscovery());
 const handlers=new Map();service.registerIpc({handle:(key,h)=>handlers.set(key,h)});
 const ipc=(key,...params)=>handlers.get('sync:'+key)({sender:{}},...params);
 return {list:async()=> (await ipc('conflicts')).items,choose:(file,choice)=>ipc('resolve-conflict',file,choice)};
}
for(const [aChoice,bChoice,finalChoice] of [
  [null,'local'],[null,'incoming'],['local','incoming'],['incoming','local'],
  ['local','local','incoming'],['incoming','incoming','local']
])test('双端首摘镜像冲突与重开，甲 '+(aChoice||'等候')+' 乙 '+bChoice+(finalChoice?' 再选择 '+finalChoice:''),async t=>{
  const {a,b,make,tick,sendContent,restart,exported,root}=await setup(t);
  const id=make(),first=make('topic',id),second=make('topic',id);
  await sendContent();tick();
  assert.ok(a.s.recordDirectExcerpt(id,first));tick();
  assert.ok(b.s.recordDirectExcerpt(id,second));
  const pending=p=>p.db.getSetting('readingPendingGrade:'+id);
  const left=pending(a),right=pending(b);
  assert.equal(left.childId,first);
  assert.equal(right.childId,second);
  const A=makePanel(a,join(root,'left'),t),B=makePanel(b,join(root,'right'),t);
  const syncOps=()=>{
    const x=exported(a,id),y=exported(b,id);
    for(const [dest,ops] of [[a,y],[b,x]]){
      assert.equal(applySyncOps(dest.db,ops).deferred,0);
      dest.s.invalidate();
    }
  };
  function syncDecisions(){
    const x=collectSyncDecisions(a.db),y=collectSyncDecisions(b.db);
    return [applySyncDecisions(a.db,y),applySyncDecisions(b.db,x)];
  }
  const check=(p,expected)=>{
    assert.deepEqual(pending(p),expected);
    assert.equal(p.db.query('SELECT due_at FROM reading_state WHERE node_id=?').get(id).due_at,expected.dueAt);
  };
  async function visible(panel){
    const items=await panel.list();
    assert.equal(items.length,1);
    assert.equal(items[0].selectable,true);
    return items[0];
  }
  syncOps();syncOps();await restart();
  const aa=await visible(A),bb=await visible(B);
  assert.equal(aa.detail.local.id,bb.detail.incoming.id);
  assert.equal(bb.detail.local.id,aa.detail.incoming.id);
  assert.deepEqual(exported(a,id).map(x=>x.id).sort(),exported(b,id).map(x=>x.id).sort());
  const pairs=new Set([aa.detail.local.id,aa.detail.incoming.id]);
  assert.equal(pairs.size,2);
  assert.ok(exported(a,id).filter(x=>pairs.has(x.id)).every(x=>x.action==='queue'));
  if(aChoice)await A.choose(aa.file,aChoice);
  await B.choose(bb.file,bChoice);
  const bExpected=bChoice==='local'?right:left;
  const stale=collectSyncDecisions(b.db);
  const result=syncDecisions();
  if(finalChoice){
    for(const r of result){
      assert.equal(r.applied,0);
      assert.equal(r.errors.length,1);
    }
    await restart();
    check(a,aChoice==='local'?left:right);check(b,bExpected);
    const again=await visible(A);
    await visible(B);
    await A.choose(again.file,finalChoice);
    assert.equal(collectSyncDecisions(a.db)[0].round,1);
    assert.deepEqual(syncDecisions(),[{applied:0,errors:[]},{applied:1,errors:[]}]);
  }else{
    assert.deepEqual(result,[{applied:aChoice?0:1,errors:[]},{applied:0,errors:[]}]);
  }
  const expected=finalChoice?(finalChoice==='local'?left:right):bExpected;
  for(const p of [a,b]){
    check(p,expected);
    assert.deepEqual(applySyncDecisions(p.db,stale),{applied:0,errors:[]});
  }
  syncOps();
  assert.deepEqual(syncDecisions(),[{applied:0,errors:[]},{applied:0,errors:[]}]);
  await restart();
  check(a,expected);check(b,expected);
  assert.deepEqual(await A.list(),[]);
  assert.deepEqual(await B.list(),[]);
  for(const p of [a,b])assert.equal(collectSyncDecisions(p.db).length,1);
});
