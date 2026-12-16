const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const {join}=require('node:path'),{tmpdir}=require('node:os'),{randomUUID}=require('node:crypto');
const {Repository,openLibraryV48,StudyService,applySyncOps,collectSyncOps,replayPendingSyncOps,
  rememberScheduleConflict,storedScheduleConflicts,isObsoleteConflict,syncIndicatorState}=require('../dist/storage-test.cjs');
async function fixture(t,name='left'){
 const root=fs.mkdtempSync(join(tmpdir(),'d01-')),dir=join(root,name);
 let now=Date.now()-86400000*5;
 const live=new Set();
 t.after(()=>{for(const db of live)db.close();fs.rmSync(root,{recursive:true,force:true})});
 async function open(path){
  const db=(await openLibraryV48(path,join(root,'backup'),now)).repository;
  live.add(db);
  const s=await StudyService.create(db,()=>now);
  return {db,s,close(){db.close();live.delete(db)}};
 }
 const f=await open(dir);
 const parentId=f.db.create({kind:'folder',title:'A'}).node.id;await f.s.hierarchyChanged();
 const id=f.db.create({kind:'cloze',title:'card',parentId,content:'front',answer:'back'}).node.id;
 f.s.register(id);f.s.setEnabled(id,true);
 const grade=({s,db},rating)=>{
  s.start(null,'cards');const q=s.focus(id,'cards');
  s.grade({sessionId:q.sessionId,revision:q.item.revision,token:q.item.token,rating});s.stop('cards');
  return collectSyncOps(db,[q.item.token])[0];
 };
 return {f,id,grade,copy:other=>{const to=join(root,other);fs.cpSync(dir,to,{recursive:true});return open(to)},reopen:()=>open(dir),tick:ms=>now+=ms};
}
const log=db=>db.query('SELECT * FROM review_log ORDER BY rowid').all();
const state=db=>db.query('SELECT * FROM review_cards ORDER BY node_id').all();
const clearId=db=>db.query("SELECT event_id FROM study_operations WHERE session_id='study-clear-v1'").get().event_id;
test('D01 remove scoped snapshot keys, invalidate stale conflict records, seed missing replay receipts and protect metadata',async t=>{
 const {f,id,grade}=await fixture(t);
 const {db,s}=f;const original=grade(f,3);
 const pending={...original,id:randomUUID()};
 const keys=['todoBeforeUpgrade:','todoAdjustment:','readingPendingGrade:'];
 for(const key of keys){db.setSetting(key+id,{secret:1});db.setSetting(key+id+'0',{secret:2})}
 db.setSetting('syncPendingOp:'+pending.id,pending);
 const other={...pending,kind:'memory',id:'memory:'+randomUUID()};
 db.setSetting('syncPendingOp:'+other.id,other);
 const conflict={nodeId:id,opId:original.id,opAt:original.reviewedAt,localAt:0,reason:'older',incoming:original,local:pending,localState:{secret:3}};
 rememberScheduleConflict(db,conflict);assert.equal(storedScheduleConflicts(db).length,1);
 const standalone={...original,id:randomUUID()};
 const clash={...conflict,opId:standalone.id,incoming:standalone,local:undefined};
 rememberScheduleConflict(db,clash);assert.equal(storedScheduleConflicts(db).length,2);
 db.query('DELETE FROM sync_op_stream WHERE event_id=?').run(original.id);
 s.clearMemoryHistory(id);s.clearMemoryHistory(id);
 for(const key of keys){assert.equal(db.getSetting(key+id),null);assert.deepEqual(db.getSetting(key+id+'0'),{secret:2})}
 assert.deepEqual(db.getSetting('syncPendingOp:'+other.id),other);
 assert.equal(db.getSetting('syncPendingOp:'+pending.id),null);
 assert.equal(isObsoleteConflict(db,clash),true);rememberScheduleConflict(db,clash);
 assert.equal(applySyncOps(db,[standalone]).skipped,1);
 assert.equal(isObsoleteConflict(db,conflict),true);rememberScheduleConflict(db,conflict);
 assert.deepEqual(storedScheduleConflicts(db),[]);
 assert.equal(applySyncOps(db,[original,pending]).skipped,2);
 assert.deepEqual(log(db),[]);assert.equal(db.sync.pendingSyncCounts().clearRatings,0);
});
test('D01 a failed clear marker rolls back schedule, history, snapshots and event receipts together',async t=>{
 const {f,id,grade}=await fixture(t);const {db,s}=f;
 grade(f,3);db.setSetting('todoAdjustment:'+id,{secret:1});
 const snapshot=()=>[log(db),state(db),db.getSetting('todoAdjustment:'+id),db.query('SELECT * FROM study_operations').all(),db.query('SELECT * FROM sync_op_stream').all()];
 const before=snapshot();
 db.db.exec("CREATE TRIGGER hist.suppress_clear BEFORE INSERT ON study_operations WHEN NEW.session_id='study-clear-v1' BEGIN SELECT RAISE(IGNORE); END");
 assert.throws(()=>s.clearMemoryHistory(id));assert.deepEqual(snapshot(),before);
});
for(const name of ['desktop','mobile']){
 test('S01 '+name+' clears twice at the same instant, peer ratings are held without old snapshots',async t=>{
  const {f,id,grade,copy,reopen,tick}=await fixture(t,name);
  const old=grade(f,4);tick(1000);f.s.clearMemoryHistory(id);const one=clearId(f.db);f.close();
  const peer=await copy(name==='desktop'?'mobile':'desktop');
  let current=await reopen();current.s.clearMemoryHistory(id);
  const two=clearId(current.db);assert.notEqual(one,two);current.close();
  const aware=await copy('after');current=await reopen();
  tick(1000);const first=grade(peer,2);tick(86400000);const second=grade(peer,4);
  assert.equal(JSON.parse(first.details).clearObservation.clearId,one);
  assert.equal(JSON.parse(second.details).clearObservation.previous,first.id);
  const before=state(current.db);
  const r=applySyncOps(current.db,[second,old,first,second]);
  assert.equal(r.applied,0);assert.equal(r.skipped,1);assert.equal(r.deferred,3);
  assert.deepEqual(log(current.db),[]);assert.deepEqual(state(current.db),before);
  current.close();current=await reopen();
  assert.equal(replayPendingSyncOps(current.db).applied,0);
  assert.equal(current.db.sync.pendingSyncCounts().clearRatings,2);
  for(const op of [first,second]){
   const saved=current.db.getSetting('clearRatingPending:'+op.id);
   assert.equal(saved.clearId,two);assert.equal(saved.fact.rating,op.rating);
   assert.equal(saved.disputed,false);
   assert.doesNotMatch(JSON.stringify(saved),/afterState|beforeState|stability|difficulty|interval|settings|revlog/);
  }
  assert.deepEqual(collectSyncOps(current.db,[first.id,second.id,old.id]),[]);
  const warning=syncIndicatorState({config:{enabled:true,peers:[{}]},status:{okPeers:1,lastCheck:Date.now(),clearRatings:2}});
  assert.equal(warning.state,'warning');assert.match(warning.title,/2/);
  const fresh=grade(aware,3);
  assert.equal(JSON.parse(fresh.details).clearObservation.clearId,two);
  assert.equal(applySyncOps(current.db,[fresh]).applied,1);
  assert.equal(applySyncOps(current.db,[old,second,first,fresh]).applied,0);
  assert.deepEqual(log(current.db).map(x=>x.event_id),[fresh.id]);
  assert.equal(current.db.sync.pendingSyncCounts().clearRatings,2);
 });
}
test('S01 missing or mismatched observations stay pending, contradictory resend never promotes the rating',async t=>{
 const {f,id,grade}=await fixture(t);
 const prior=grade(f,3);f.s.clearMemoryHistory(id);
 const unknown={...prior,id:randomUUID(),details:'{}'};
 const misbound={...prior,id:randomUUID(),details:JSON.stringify({clearObservation:{eventId:prior.id,cardId:id,clearId:clearId(f.db),previous:null}})};
 const resend={...unknown,rating:4,details:JSON.stringify({clearObservation:{eventId:unknown.id,cardId:id,clearId:clearId(f.db),previous:null}})};
 assert.equal(applySyncOps(f.db,[unknown,misbound,resend]).deferred,3);
 assert.equal(f.db.getSetting('clearRatingPending:'+unknown.id).disputed,true);
 assert.equal(f.db.sync.pendingSyncCounts().clearRatings,2);assert.deepEqual(log(f.db),[]);
});
