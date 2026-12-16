const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,mkdirSync,writeFileSync}=require('node:fs');
const {tmpdir}=require('node:os'),{join}=require('node:path');
const {Repository,StudyService,collectSyncIds,collectSyncOps,applySyncOps,storedScheduleConflicts,
 rememberScheduleConflict,archiveScheduleConflict,resolveSyncConflict,syncDecisionFor,isObsoleteConflict,syncDecisionDispute,
 collectSyncDecisions,applySyncDecisions,createSyncService,ContentJournal,writeSnapshot,restoreSnapshot}=require('../dist/storage-test.cjs');

async function pair(){
 const root=mkdtempSync(join(tmpdir(),'conflict-recovery-')),a=new Repository(join(root,'a')),b=new Repository(join(root,'b'));
 const nodes=[
  {id:'deck',parentId:null,sourceId:null,kind:'folder',title:'root',content:'',answer:'',anchor:null,position:0},
  {id:'card',parentId:'deck',sourceId:null,kind:'cloze',title:'card',content:'question',answer:'answer',anchor:null,position:1},
 ];
 const now=Date.now()-60000;
 for(const [db,rating] of [[a,3],[b,1]]){
  db.importData(nodes,'fixture');const study=await StudyService.create(db,()=>now);
  study.setEnabled('card',true);
  const snapshot=study.start();
  study.grade({sessionId:snapshot.sessionId,token:snapshot.item.token,revision:snapshot.item.revision,rating});
 }
 return {root,a,b,ops:collectSyncOps(a,collectSyncIds(a))};
}

test('schedule conflicts survive restart, deduplicate, and remain selectable when files cannot be written',async()=>{
 const fixture=await pair(),{root,a}=fixture;let b=fixture.b;
 try{
  const result=applySyncOps(b,fixture.ops);assert.equal(result.conflicts.length,1);
  assert.equal(storedScheduleConflicts(b).length,1);
  b.close();b=new Repository(join(root,'b'));
  applySyncOps(b,fixture.ops);assert.equal(storedScheduleConflicts(b).length,1);
  const dataDir=join(root,'host'),stateDir=join(root,'state');mkdirSync(dataDir);mkdirSync(stateDir);
  writeFileSync(join(dataDir,'conflicts'),'directory unavailable');
  const call=async(action,payload)=>{
   if(action==='syncConflictRecords')return storedScheduleConflicts(b).filter(record=>payload?.includeArchived||!record.archived||syncDecisionDispute(b,record.detail));
   if(action==='syncConflictResolutions')return Object.fromEntries(payload.items.map(item=>[item.file,{resolution:syncDecisionFor(b,item.detail),dispute:syncDecisionDispute(b,item.detail)}]));
   if(action==='syncConflictObsolete')return isObsoleteConflict(b,payload.conflict);
   if(action==='syncResolveConflict')return resolveSyncConflict(b,payload.file,payload.conflict,payload.choice);
   if(action==='syncArchiveConflict'){archiveScheduleConflict(b,payload.file,payload.reason);return;}
   if(action==='syncRememberConflict'){rememberScheduleConflict(b,payload.detail,payload.peer,payload.file);return;}
   throw Error(action);
  };
  const service=createSyncService({call,waitForDatabase:async()=>{},isDatabaseRunning:()=>true,
   isMainWindow:()=>true,isEditingElsewhere:()=>false,dataDir,stateDir,getVersion:()=> 'test',writeLog:()=>{}});
  const handlers=new Map();service.registerIpc({handle:(name,handler)=>handlers.set(name,handler)});
  const event={sender:{}};
  const pending=await handlers.get('sync:conflicts')(event);
  assert.equal(pending.count,1);
  assert.equal(pending.items[0].selectable,true);
  await handlers.get('sync:resolve-conflict')(event,pending.items[0].file,'local');
  assert.equal((await handlers.get('sync:conflicts')(event)).count,0);
  assert.equal((await handlers.get('sync:conflict-history')(event)).schedule.length,1);
  assert.equal(storedScheduleConflicts(b)[0].archived,true);
  const decision=collectSyncDecisions(b)[0];
  const other=decision.pair.find(id=>id!==decision.operationId);
  assert.ok(applySyncDecisions(b,[{...decision,operationId:other}]).errors.length);
  assert.equal((await handlers.get('sync:conflicts')(event)).count,1,'归档后收到相反裁决仍能再次选择');
  service.stopDiscovery();
 }finally{a.close();b.close();}
});

test('conflict persistence failure rolls back received log and its conflict together',async()=>{
 const {a,b,ops}=await pair();
 try{
  const before=Number(b.query('SELECT count(*) n FROM review_log').get().n);
  b.db.exec("CREATE TRIGGER fail_conflict BEFORE INSERT ON settings WHEN new.key GLOB 'syncConflictRecord:*' BEGIN SELECT RAISE(ABORT,'conflict store failed'); END");
  assert.throws(()=>applySyncOps(b,ops),/conflict store failed/);
  assert.equal(Number(b.query('SELECT count(*) n FROM review_log').get().n),before);
  assert.equal(storedScheduleConflicts(b).length,0);
  b.db.exec('DROP TRIGGER fail_conflict');
  assert.equal(applySyncOps(b,ops).conflicts.length,1);
 }finally{a.close();b.close();}
});

test('snapshot restore rotates local index and invalidates old acknowledgements before new changes',async()=>{
 const root=mkdtempSync(join(tmpdir(),'snapshot-generation-')),live=join(root,'live');
 let db=new Repository(live);const peer=new Repository(join(root,'peer'));
 try{
  const folder=db.create({kind:'folder',title:'base'}).node,journal=new ContentJournal(db);
  journal.captureDirty();
  const oldIndex=journal.indexId(),snapshot=await writeSnapshot(live,join(root,'snapshots'));
  db.rename(folder.id,'after snapshot');journal.captureDirty();
  const remote=new ContentJournal(peer),page=journal.listSince(0);
  remote.receive(journal.readVersions(page.entries.map(item=>item.id)));
  remote.savePeerSeq('original',oldIndex,page.lastSeq);
  db.close();
  await restoreSnapshot(snapshot,live,async()=>{});
  db=new Repository(live);
  const restored=new ContentJournal(db);
  assert.notEqual(restored.indexId(),oldIndex);
  assert.equal(restored.acknowledge('peer',oldIndex,1),false);
  db.rename(folder.id,'new after restore');restored.captureDirty();
  const since=remote.peerSeq('original',restored.indexId());
  assert.equal(since,0);
  const newPage=restored.listSince(since);
  remote.receive(restored.readVersions(newPage.entries.map(item=>item.id)));
  assert.ok(newPage.entries.some(item=>remote.readVersions([item.id])[0].value?.title==='new after restore'));
 }finally{db.close();peer.close();}
});

test('排程历史仅透传库内已被最新选择取代的原因，忽略其他原因和磁盘自报',async()=>{
 const root=mkdtempSync(join(tmpdir(),'schedule-history-')),dataDir=join(root,'data'),stateDir=join(root,'state');
 const dir=join(dataDir,'conflicts','resolved');mkdirSync(dir,{recursive:true});mkdirSync(stateDir);
 const reason='已被最新选择取代';
 for(const file of ['disk.json','both.json'])writeFileSync(join(dir,file),JSON.stringify({nodeId:'card',reason}));
 const call=async(action,payload)=>{
  assert.equal(action,'syncConflictRecords');assert.equal(payload.includeArchived,true);
  return ['both.json','db.json','other.json'].map(file=>({file,archived:true,at:1,peer:'test',detail:{nodeId:'card'},reason:file==='other.json'?'其他内部原因':reason}));
 };
 const service=createSyncService({call,waitForDatabase:async()=>{},isDatabaseRunning:()=>true,
  isMainWindow:()=>true,isEditingElsewhere:()=>false,dataDir,stateDir,getVersion:()=> 'test',writeLog:()=>{}});
 try{
  const handlers=new Map();service.registerIpc({handle:(name,handler)=>handlers.set(name,handler)});
  const {schedule}=await handlers.get('sync:conflict-history')({sender:{}});
  assert.equal(schedule.length,4);
  assert.deepEqual(Object.fromEntries(schedule.map(row=>[row.file,row.reason])),{'disk.json':undefined,'both.json':reason,'db.json':reason,'other.json':undefined});
 }finally{service.stopDiscovery();require('node:fs').rmSync(root,{recursive:true,force:true});}
});
