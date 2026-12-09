const {test}=require('node:test');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const {mkdtempSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {EventIdSet,Repository,StudyService,createEventIndexReader,collectSyncIds,collectSyncOps,recordMemoryEvent,collectMemoryGarbage,eventBucketDigests,eventBucketDifference,eventBucketReply,eventIdsDigest,eventIndexReply,eventIndexDifference,createSyncHttpServer,createSyncRequestVerifier,syncPeerPost}=require('../dist/storage-test.cjs');

test('event index digest compares sets and falls back to legacy lists without suppressing differences',()=>{
 const ids=['memory:a','review:b','schedule:c'];
 const digest=eventIdsDigest(ids);
 assert.equal(digest,eventIdsDigest([...ids].reverse().concat(ids[0])));
 assert.notEqual(digest,eventIdsDigest(ids.slice(1)));
 assert.notEqual(eventIdsDigest(['ab','c']),eventIdsDigest(['a','bc']));
 assert.deepEqual(eventIndexDifference(ids,digest,eventIndexReply([...ids].reverse(),digest)),{toFetch:[],toSend:[]});
 assert.deepEqual(eventIndexReply(ids,undefined),{ids,scheduleChoices:2});
 const changed=['memory:a','remote:d'];
 const expected={toFetch:['remote:d'],toSend:['review:b','schedule:c']};
 assert.deepEqual(eventIndexDifference(ids,digest,eventIndexReply(changed,digest)),expected);
 assert.deepEqual(eventIndexDifference(ids,digest,{ids:changed}),expected,'old peer response remains supported');
 assert.throws(()=>eventIndexDifference(ids,digest,{unchanged:true,digest:'wrong'}),/Invalid/);
 assert.throws(()=>eventIndexDifference(ids,digest,{}),/Invalid/);
 assert.deepEqual(eventIndexDifference([],eventIdsDigest([]),eventIndexReply([],eventIdsDigest([]))),{toFetch:[],toSend:[]});
});

test('signed HTTP event index omits an unchanged large list and preserves legacy and changed replies',async()=>{
 let ids=Array.from({length:100000},(_,i)=>'memory:'+String(i).padStart(64,'0'));
 const secret='event-index-test';let mode;const requested=[];
 const server=createSyncHttpServer({passphrase:()=>secret,verify:createSyncRequestVerifier(':memory:'),waitForDatabase:async()=>{},
  call:async(action,payload)=>{assert.equal(action,'syncIdsAll');mode=payload.studyChanges;requested.push(payload.digestOnly?'digest':'ids');return payload.digestOnly?eventIdsDigest(ids):[...ids].reverse();},
  getVersion:()=>'test',deviceId:'peer',async promoteLegacyDecisions(){},async writeConflicts(){},onError(error){throw error;}});
 server.listen(0,'127.0.0.1');await once(server,'listening');
 try{
  const url='127.0.0.1:'+server.address().port;
  const post=body=>syncPeerPost(url,secret)('/sync/ids',body);
  assert.equal((await syncPeerPost(url,secret)('/sync/ping',{})).eventBuckets,1);
  const knownBuckets=eventBucketDigests(ids);
  const digest=eventIdsDigest(ids),same=await post({studyChanges:1,knownDigest:digest,requestBuckets:1});
  assert.equal(mode,1);assert.equal(same.unchanged,true);assert.equal(same.ids,undefined);
  assert.deepEqual(requested,['digest']);
  assert.ok(Buffer.byteLength(JSON.stringify(same))<150);
  assert.deepEqual(eventIndexDifference(ids,digest,same),{toFetch:[],toSend:[]});
  const legacy=await post({studyChanges:1});assert.equal(legacy.ids.length,100000);
  ids.push('review:new');
  const retry=await post({studyChanges:1,knownDigest:digest,requestBuckets:1});
  assert.deepEqual(retry,{bucketRetry:true,scheduleChoices:2});
  const bucketed=await post({studyChanges:1,knownBuckets});
  assert.equal(bucketed.changedBuckets.length,1);
  assert.ok(Buffer.byteLength(JSON.stringify(bucketed))<200000);
  assert.deepEqual(eventBucketDifference(ids.slice(0,-1),bucketed),{toFetch:['review:new'],toSend:[]});
  const changed=await post({studyChanges:1,knownDigest:digest});
  assert.equal(changed.ids.length,100001);assert.equal(changed.unchanged,undefined);
  assert.deepEqual(eventIndexDifference(ids.slice(0,-1),digest,changed),{toFetch:['review:new'],toSend:[]});
 }finally{await new Promise(resolve=>server.close(resolve));}
});

test('event buckets preserve both replay orders, including empty and legacy buckets',()=>{
 const shared=['base:1','base:2'];
 const local=['review:local1',...shared,'schedule:local2'];
 const remote=['memory:remote3',...shared,'review:remote1','reading:remote2'];
 const known=eventBucketDigests(local);
 assert.deepEqual(eventBucketDigests([...local].reverse().concat(local[0])),known);
 const expected={toFetch:['memory:remote3','review:remote1','reading:remote2'],toSend:['review:local1','schedule:local2']};
 assert.deepEqual(eventBucketDifference(local,eventBucketReply(remote,known)),expected);
 assert.deepEqual(eventBucketDifference(local,{ids:remote}),expected);
 assert.deepEqual(eventBucketDifference(local,eventBucketReply([],known)),{toFetch:[],toSend:local});
 assert.equal(eventBucketReply(remote,known.slice(1)),null);
 assert.throws(()=>eventBucketDifference(local,{ids:remote,changedBuckets:[]}),/Invalid/);
 assert.throws(()=>eventBucketDifference(local,{ids:[],changedBuckets:[1,1]}),/Invalid/);
 assert.throws(()=>eventBucketDifference(local,{ids:[],changedBuckets:[64]}),/Invalid/);
});

test('cached event index tracks local and external commits, mode, rollback and garbage collection',async()=>{
 const root=mkdtempSync(join(tmpdir(),'event-index-cache-'));
 let db,other;
 try{
  db=new Repository(join(root,'library'));
  other=new Repository(join(root,'library'));
  const folder=db.create({kind:'folder',title:'Fixture'}).node;
  const card=db.create({kind:'cloze',parentId:folder.id,content:'Question',answer:'Answer'}).node;
  const service=await StudyService.create(db);
  service.register(card.id);
  const reader=createEventIndexReader(db);
  const empty=reader.digest(true);
  assert.equal(empty,eventIdsDigest([]));
  const stable=reader.ids(true);
  db.setSetting('theme','dark');
  db.save({id:card.id,revision:card.revision,content:'Updated',answer:'Answer'});
  assert.strictEqual(reader.ids(true),stable);
  assert.equal(db.query("SELECT count(*) AS n FROM main.sqlite_schema WHERE name='sync_event_index_revision'").get().n,0);
  assert.equal(other.query("SELECT count(*) AS n FROM sqlite_temp_schema WHERE name='sync_event_index_revision'").get().n,0);
  assert.equal(createEventIndexReader(db).digest(true),empty);
  service.setEnabled(card.id,true);
  assert.notEqual(reader.digest(true),empty);
  assert.equal(reader.ids(true).length,1);
  assert.equal(reader.digest(false),empty);
  assert.equal(reader.ids(true).length,1);

  const edge={scope:'prerequisite',a:card.id,b:'second',state:'on',payload:{mode:'require',origin:'manual'}};
  const older=Date.now()-100*86400000;
  recordMemoryEvent(other,edge,older);
  assert.equal(reader.ids(true).length,2);
  const withExternal=reader.digest(true);
  assert.throws(()=>db.transaction(()=>{
   recordMemoryEvent(db,{...edge,state:'off'},older+1);
   assert.notEqual(reader.digest(true),withExternal);
   throw Error('rollback fixture');
  }),/rollback fixture/);
  assert.equal(reader.digest(true),withExternal);
  recordMemoryEvent(db,{...edge,state:'off'},older+2);
  assert.equal(reader.ids(true).length,3);
  assert.equal(collectMemoryGarbage(db),1);
  assert.equal(reader.ids(true).length,2);
  assert.notEqual(reader.digest(true),withExternal);

  const insert=db.query("INSERT INTO review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state) VALUES(?,?,?,3,'fixture','null','null')");
  insert.run('first-test-event',card.id,4);
  insert.run('second-test-event',card.id,5);
  const ordered=()=>reader.ids(true).filter(id=>id.endsWith('-test-event'));
  assert.deepEqual(ordered(),['first-test-event','second-test-event']);
  const orderDigest=reader.digest(true);
  db.query('UPDATE review_log SET reviewed_at=? WHERE event_id=?').run(6,'first-test-event');
  assert.deepEqual(ordered(),['second-test-event','first-test-event']);
  assert.equal(reader.digest(true),orderDigest);
  const beforeUndo=reader.ids(true);
  db.query('UPDATE review_log SET undone_at=? WHERE event_id=?').run(7,'first-test-event');
  assert.strictEqual(reader.ids(true),beforeUndo);
  db.query('DELETE FROM review_log WHERE event_id=?').run('first-test-event');
  assert.deepEqual(ordered(),['second-test-event']);
 }finally{other?.close();db?.close();rmSync(root,{recursive:true,force:true});}
});

test('event ID array reads preserve legacy ordering, same-time sequence and shared statement rows',()=>{
 const root=mkdtempSync(join(tmpdir(),'event-index-order-'));
 let db;
 try{
  db=new Repository(join(root,'library'));
  const folder=db.create({kind:'folder',title:'Fixture'}).node;
  const card=db.create({kind:'cloze',parentId:folder.id,content:'Question',answer:'Answer'}).node;
  const score=db.query("INSERT INTO review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state) VALUES(?,?,10,3,'fixture','null','null')");
  const read=db.query("INSERT INTO reading_log(event_id,node_id,reviewed_at,action,before_state,after_state) VALUES(?,?,10,'read','null','null')");
  const operation=db.query("INSERT INTO study_operations(event_id,session_id,node_id,kind,reviewed_at,before_state,after_state) VALUES(?,?,?,?,10,'null',?)");
  score.run('legacy-z',card.id);
  score.run('review-new',card.id);
  read.run('reading-new',card.id);
  read.run('legacy-a',card.id);
  operation.run('review-new','fixture',card.id,'fsrs','null');
  operation.run('schedule:fixture','sync-schedule-v1',card.id,'reading',JSON.stringify({schedule:'{}',details:JSON.stringify({action:'queue'})}));
  operation.run('reading-new','fixture',card.id,'reading','null');
  recordMemoryEvent(db,{scope:'prerequisite',a:card.id,b:'other',state:'off',payload:{}},5);

  const modern=collectSyncIds(db,true);
  assert.deepEqual(modern.slice(0,-1),['legacy-a','legacy-z','review-new','schedule:fixture','reading-new']);
  assert.match(modern.at(-1),/^memory:/);
  assert.deepEqual(collectSyncOps(db,modern).map(op=>op.id),modern);
  const legacy=collectSyncIds(db,false);
  assert.equal(legacy[0],modern.at(-1));
  assert.deepEqual(new Set(legacy.slice(1)),new Set(['legacy-a','legacy-z','review-new','reading-new']));
  const row=db.query('SELECT event_id FROM review_log').get();
  assert.equal(typeof row.event_id,'string','other access to a cached SQL statement still reads named fields');
 }finally{db?.close();rmSync(root,{recursive:true,force:true});}
});

test('event index rereads only the changed local source and retains both wire orderings',()=>{
 const root=mkdtempSync(join(tmpdir(),'event-index-sources-'));
 let db,external;
 try{
  const library=join(root,'library');
  db=new Repository(library);
  external=new Repository(library);
  const folder=db.create({kind:'folder',title:'Fixture'}).node;
  const card=db.create({kind:'cloze',parentId:folder.id,content:'Question',answer:'Answer'}).node;
  const calls={history:0,memory:0,retired:0};
  const query=db.query.bind(db);
  db.query=sql=>{
   if(sql.includes('WITH events AS'))calls.history++;
   else if(sql==='SELECT event_id FROM memory_events')calls.memory++;
   else if(sql==='SELECT event_id FROM retired_memory_events')calls.retired++;
   return query(sql);
  };
  const reader=createEventIndexReader(db);
  const before=reader.digest(true,true);
  assert.deepEqual(calls,{history:1,memory:1,retired:1});

  const edge={scope:'relation',a:card.id,b:'other',state:'on',payload:{kind:'related'}};
  recordMemoryEvent(db,edge,1);
  assert.notEqual(reader.digest(true,true),before);
  // 摘要走增量编号表，不再为一个新事件重读来源；ids/listing 仍按来源版本重读。
  assert.deepEqual(calls,{history:1,memory:1,retired:1});
  // 摘要与全量重扫一致；collectSyncIds 直接查库也会被计数器统计，回滚这部分以免影响后续断言。
  const cachedDigest=reader.digest(true),afterIncremental={...calls};
  const rescanned=eventIdsDigest(collectSyncIds(db,true));
  calls.history=afterIncremental.history;calls.memory=afterIncremental.memory;calls.retired=afterIncremental.retired;
  assert.equal(cachedDigest,rescanned);

  const score=query("INSERT INTO review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state) VALUES(?,?,?,3,'fixture','null','null')");
  score.run('review-fixture',card.id,2);
  assert.equal(reader.ids(true)[0],'review-fixture');
  assert.deepEqual(calls,{history:2,memory:2,retired:1});
  const available=reader.ids(true);
  query("INSERT INTO retired_memory_events(event_id) VALUES('memory:retired-fixture')").run();
  assert.strictEqual(reader.ids(true),available);
  assert.deepEqual(reader.listing(true).retiredIds,['memory:retired-fixture']);
  assert.deepEqual(calls,{history:2,memory:2,retired:2});

  assert.match(reader.ids(false)[0],/^memory:/);
  assert.equal(reader.ids(true)[0],'review-fixture');
  assert.deepEqual(calls,{history:3,memory:2,retired:2});
  recordMemoryEvent(external,{...edge,state:'off'},3);
  assert.equal(reader.ids(true).length,3);
  reader.listing(true);
  assert.deepEqual(calls,{history:4,memory:3,retired:3});
 }finally{external?.close();db?.close();rmSync(root,{recursive:true,force:true});}
});

test('编号集合增删后的摘要始终等于全量摘要（含空集合起步、非 ASCII 编号）',()=>{
 const set=new EventIdSet([]);
 assert.equal(set.digest(),eventIdsDigest([]),'空集合摘要是 [] 的摘要');
 set.add('b');
 assert.equal(set.digest(),eventIdsDigest(['b']),'空集合插入不能写出 [,"b"]');
 set.add('a');
 assert.equal(set.digest(),eventIdsDigest(['a','b']));
 set.add('c');
 assert.equal(set.digest(),eventIdsDigest(['a','b','c']));
 set.add('b');
 assert.equal(set.digest(),eventIdsDigest(['a','b','c']),'重复编号不改变集合');
 set.remove('a');
 assert.equal(set.digest(),eventIdsDigest(['b','c']));
 set.remove('b');
 assert.equal(set.digest(),eventIdsDigest(['b','c']),'同编号加两次要删两次才出集合');
 set.remove('b');set.remove('c');
 assert.equal(set.digest(),eventIdsDigest([]),'删空后回到空集合摘要');
 set.add('z');
 assert.equal(set.digest(),eventIdsDigest(['z']));
 set.reset(['m','n']);
 assert.equal(set.digest(),eventIdsDigest(['m','n']),'reset 之后不能返回旧缓存');
 set.reset(['事件一','事件二','a']);
 assert.equal(set.digest(),eventIdsDigest(['事件一','事件二','a']),'偏移按字节算，非 ASCII 编号也不能错位');
 set.add('事件零');
 assert.equal(set.digest(),eventIdsDigest(['事件一','事件二','a','事件零']));
});
