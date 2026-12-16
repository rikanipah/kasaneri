const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const {join}=require('node:path'),{tmpdir}=require('node:os');
const {openLibraryV48,StudyService,applySyncOps,collectSyncOps,collectSyncIds,createEventIndexReader,DatabaseClient,listClearRatings,resolveClearRatings}=require('../dist/storage-test.cjs');
async function fixture(t,name='left'){
 const root=fs.mkdtempSync(join(tmpdir(),'s01-')),dir=join(root,name);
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
 return {dir,f,id,grade,copy:other=>{const to=join(root,other);fs.cpSync(dir,to,{recursive:true});return open(to)},reopen:()=>open(dir),tick:ms=>now+=ms};
}
const log=db=>db.query('SELECT * FROM review_log ORDER BY rowid').all();
const state=db=>db.query('SELECT * FROM review_cards ORDER BY node_id').all();

async function prepare(t){
 const f=await fixture(t);
 const old=f.grade(f.f,3);f.f.close();
 const peer=await f.copy('offline'),local=await f.reopen();
 f.tick(100);local.s.clearMemoryHistory(f.id);
 f.tick(100);const first=f.grade(peer,2),second=f.grade(peer,4);
 peer.close();return {...f,...local,old,first,second};
}
const choose=(db,choice='keep')=>{
 const [{cardId,token}]=listClearRatings(db);return {cardId,token,choice};
};
test('S01 same millisecond chain, atomic rollback and no export through live index or resends',async t=>{
 const {db,id,first,second,old}=await prepare(t);
 assert.equal(first.reviewedAt,second.reviewedAt);
 const index=createEventIndexReader(db),digest=index.digest(true);
 applySyncOps(db,[second]);assert.equal(listClearRatings(db)[0].canKeep,false);
 const stale=choose(db,'discard');
 applySyncOps(db,[first,old]);assert.throws(()=>resolveClearRatings(db,stale));
 const decision=choose(db);const before=state(db);
 db.db.exec("CREATE TRIGGER reject_final BEFORE INSERT ON settings WHEN NEW.key GLOB 'clearRatingDecision:*' BEGIN SELECT RAISE(IGNORE); END");
 assert.throws(()=>resolveClearRatings(db,decision));
 assert.deepEqual(state(db),before);assert.deepEqual(log(db),[]);
 assert.deepEqual(choose(db),decision);assert.equal(db.sync.pendingSyncCounts().clearRatings,2);
 db.db.exec('DROP TRIGGER reject_final');
 db.db.exec('CREATE TRIGGER reject_update BEFORE UPDATE ON review_cards BEGIN SELECT RAISE(IGNORE); END');
 assert.throws(()=>resolveClearRatings(db,decision));
 assert.deepEqual(choose(db),decision);assert.deepEqual(log(db),[]);assert.deepEqual(state(db),before);
 db.db.exec('DROP TRIGGER reject_update');
 resolveClearRatings(db,decision);resolveClearRatings(db,decision);
 assert.throws(()=>resolveClearRatings(db,{...decision,choice:'discard'}));
 const after=log(db);assert.deepEqual(after.map(r=>r.event_id),[first.id,second.id]);
 assert.equal(JSON.parse(after[0].before_state).reps,0);
 assert.equal(JSON.parse(after[1].before_state).reps,1);
 assert.equal(state(db).find(r=>r.node_id===id).reps,2);
 assert.equal(index.digest(true),digest);
 for(const ids of [index.ids(true),collectSyncIds(db),collectSyncIds(db,true)])
   for(const op of [old,first,second])assert.ok(!ids.includes(op.id));
 assert.deepEqual(collectSyncOps(db,[first.id,second.id]),[]);
 assert.equal(applySyncOps(db,[{...first,undoneAt:Date.now()},old,second]).skipped,3);
 assert.deepEqual(log(db),after);assert.deepEqual(listClearRatings(db),[]);
});
test('S01 later review prevents stale overwrite and remains intact after discard',async t=>{
 const local=await prepare(t);const {db,first,second,grade}=local;
 applySyncOps(db,[first,second]);const stale=choose(db);
 const valid=grade(local,4);const snapshot=state(db);
 assert.equal(listClearRatings(db)[0].canKeep,false);
 for(const input of [stale,choose(db)])assert.throws(()=>resolveClearRatings(db,input));
 resolveClearRatings(db,choose(db,'discard'));
 assert.equal(applySyncOps(db,[second,first]).skipped,2);
 assert.deepEqual(log(db).map(r=>r.event_id),[valid.id]);assert.deepEqual(state(db),snapshot);
});
test('S01 divergent siblings and contradictory repeats never qualify for recalculation',async t=>{
 const {db,first,second}=await prepare(t);
 const details=JSON.parse(second.details);
 details.clearObservation.previous=JSON.parse(first.details).clearObservation.previous;
 applySyncOps(db,[first,{...second,details:JSON.stringify(details)}]);
 assert.equal(listClearRatings(db)[0].canKeep,false);
 assert.throws(()=>resolveClearRatings(db,choose(db)));
 applySyncOps(db,[second]);assert.equal(listClearRatings(db)[0].canKeep,false);
 assert.deepEqual(log(db),[]);
});
for(const choice of ['keep','discard'])test('S01 worker validates, commits and reopens '+choice,async t=>{
 const {dir,id,first,second,close,reopen}=await prepare(t);close();
 const {Worker}=require('node:worker_threads');
 const client=new DatabaseClient(new Worker(require('node:path').resolve('dist/worker.cjs'),{workerData:{libraryDir:dir,expectedSchema:48,locale:'en'}}),()=>{});
 try{
 await client.ready;const call=client.request.bind(client);
 await call('syncApplyOps',{ops:[second,first]});
 const [group]=await call('syncClearRatings');
 assert.equal(group.title,'card');assert.equal(group.count,2);assert.ok(group.canKeep);
 const input={cardId:id,token:group.token,choice};
 for(const bad of [null,{}, {...input,choice:'all'}, {...input,token:42},{...input,rows:[]}])
   await assert.rejects(call('syncChooseRatings',bad),/Invalid request/);
 assert.equal(await call('syncChooseRatings',input),true);
 await call('syncApplyOps',{ops:[first,second]});
 assert.deepEqual(await call('syncClearRatings'),[]);
 }finally{await client.close()}
 const {db}=await reopen();assert.equal(log(db).length,choice==='keep'?2:0);
 assert.equal(db.sync.pendingSyncCounts().clearRatings,0);
});
