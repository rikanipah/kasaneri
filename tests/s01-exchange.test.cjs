const {test}=require('node:test'),assert=require('node:assert/strict');
const {Worker}=require('node:worker_threads'),{once}=require('node:events');
const fs=require('node:fs'),{resolve,join}=require('node:path'),{tmpdir}=require('node:os');
const {openLibraryV48,StudyService,DatabaseClient,createSyncHttpServer,createSyncRequestVerifier,
 runSyncWithPeer,collectClearMarkers,collectClearDecisions,collectSyncOps}=require('../dist/storage-test.cjs');
const secret='loopback-only-30',version='0.9.0';
async function prepare(t,extras=true,sequence='once'){
 const root=fs.mkdtempSync(join(tmpdir(),'exchange-')),left=join(root,'A'),right=join(root,'B'),active=new Set();
 t.after(async()=>{for(const c of active)await c.close();fs.rmSync(root,{recursive:true,force:true})});
 let now=Date.now()-5*86400000;
 async function open(path){
  const db=(await openLibraryV48(path,join(root,'backup'),now)).repository;
  active.add(db);const s=await StudyService.create(db,()=>now);
  return {db,s,close(){db.close();active.delete(db)}};
 }
 const a=await open(left),parentId=a.db.create({kind:'folder',title:'A'}).node.id;
 await a.s.hierarchyChanged();
 const id=a.db.create({kind:'cloze',parentId,title:'item',content:'Q',answer:'A'}).node.id;
 a.s.register(id);a.s.setEnabled(id,true);
 function grade({s},rating){
  s.start(null,'cards');const {item,sessionId}=s.focus(id,'cards');
  s.grade({sessionId,token:item.token,revision:item.revision,rating});s.stop('cards');return item.token;
 }
 const old=grade(a,4);a.close();fs.cpSync(left,right,{recursive:true});
 const before=await open(left);now+=1000;
 async function setDefault(s,defaultPriority){
   const {settings,shortcuts}=s.config();
   await s.saveConfig({settings:{...settings,defaultPriority},shortcuts});
 }
 if(sequence==='custom')await setDefault(before.s,8);
 before.s.clearMemoryHistory(id);
 const [first] = collectClearMarkers(before.db);
 before.close();
 if (sequence !== 'once') {
   const next = await open(left);
   if (sequence === 'graded') grade(next, 3);
   now += 1000;
   if(sequence==='custom')await setDefault(next.s,10);
   next.s.clearMemoryHistory(id);
   next.close();
 }
 const b=await open(right);now+=5000;
 const ids=extras?[grade(b,2),grade(b,3)]:[];b.close();
 async function worker(libraryDir){
  const c=new DatabaseClient(new Worker(resolve('dist/worker.cjs'),{workerData:{libraryDir,expectedSchema:48,locale:'en'}}),()=>{});
  active.add(c);await c.ready;
  return {call:c.request.bind(c),close:async()=>{await c.close();active.delete(c)}};
 }
 const A=await worker(left),B=await worker(right);
 async function sync(reverse=false){
  const [local,remote,one,two]=reverse?[B,A,'device-b','device-a']:[A,B,'device-a','device-b'];
  const errors=[],noop=()=>{};
  const server=createSyncHttpServer({requirePriorityScale:true,contentSync:false,passphrase:()=>secret,
   verify:createSyncRequestVerifier(':memory:'),waitForDatabase:async()=>{},call:remote.call,getVersion:()=>version,
   deviceId:two,promoteLegacyDecisions:async()=>{},writeConflicts:async()=>{},onError:e=>errors.push(e)});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  try{
   const base='127.0.0.1:'+server.address().port;
   const ctx={identity:{requirePriorityScale:true,deviceId:one,deviceName:one,passphrase:secret,port:0,getVersion:()=>version},
    contentSync:false,status:{pulled:0,pushed:0,peerBuilds:{},peerVersions:{}},
    state:{call:local.call,nudgeAddresses:new Set(),reportedPeerVersions:new Map(),contentWaitByDevice:new Map()},
    log:{writeLog:noop,pushSyncLog:noop,getLastLogSignature:()=>'',setLastLogSignature:noop,recordFailure:noop},
    sync:{writeConflicts:async()=>{},promoteLegacyDecisions:async()=>{},saveLastOk:noop,refreshPendingCounts:async()=>{}}};
   await runSyncWithPeer(ctx,base,new AbortController().signal,noop);
  } finally {server.closeAllConnections();await new Promise(r=>server.close(r))}
  assert.deepEqual(errors,[]);
 }
 return {A,B,id,ids,old,first,sync,finish:async()=>{await A.close();await B.close();return [await open(left),await open(right)]}};
}
for(const sequence of ['once','repeat'])for(const choice of ['keep','discard'])test('S01 signed HTTP '+sequence+' '+choice+' across two workers with offline ratings and reversed reconnect',async t=>{
 const {A,B,id,sync,ids,old,finish}=await prepare(t,true,sequence);
 await sync(choice==='discard');
 const [group]=await A.call('syncClearRatings');
 assert.equal(group?.count,2);assert.ok(group.canKeep);
 assert.deepEqual(await B.call('syncClearRatings'),[]);
 assert.equal((await B.call('syncOps',{ids})).length,2);
 await A.call('syncChooseRatings',{choice,token:group.token,cardId:id});
 await sync(choice==='keep');await sync();
 const [a,b]=await finish();
 const rows=db=>db.query('SELECT event_id,rating,reviewed_at,after_state FROM review_log ORDER BY rowid').all();
 assert.deepEqual(collectClearMarkers(a.db),collectClearMarkers(b.db));
 assert.equal(collectClearDecisions(a.db).length,1);
 assert.deepEqual(collectClearDecisions(b.db),collectClearDecisions(a.db));
 assert.deepEqual(rows(a.db).map(r=>r.event_id),choice==='keep'?ids:[]);
 assert.deepEqual(rows(a.db),rows(b.db));
 for(const {db} of [a,b]){
   assert.deepEqual(collectSyncOps(db,[old,...ids]),[]);
   assert.equal(db.query("SELECT count(*) n FROM settings WHERE key GLOB 'clear*Pending:*' OR key GLOB 'clearRatingWaiting:*'").get().n,0);
 }
});
test('S01 signed HTTP same baseline accepts the clear only once',async t=>{
 const {sync,finish}=await prepare(t,false);
 await sync();await sync(true);
 const [a,b]=await finish();
 assert.equal(collectClearMarkers(a.db).length,1);
 assert.deepEqual(collectClearMarkers(b.db),collectClearMarkers(a.db));
 assert.equal(b.db.query('SELECT count(*) n FROM review_log').get().n,0);
});

test('S01 a new post-clear rating waits for the decision on the offline peer',async t=>{
 const {A,B,id,sync,ids,finish}=await prepare(t);
 await sync();
 await A.call('reviewStart',{mode:'cards'});
 const {item,sessionId}=await A.call('reviewFocus',{id,mode:'cards'});
 await A.call('reviewGrade',{sessionId,revision:item.revision,token:item.token,rating:4});
 await A.call('reviewStop',{mode:'cards'});
 await sync(true);
 assert.deepEqual((await B.call('syncOps',{ids:[...ids,item.token]})).map(x=>x.id),ids);
 const [group]=await A.call('syncClearRatings');
 assert.equal(group.canKeep,false);
 await A.call('syncChooseRatings',{cardId:id,choice:'discard',token:group.token});
 await sync();await sync(true);
 const [a,b]=await finish();
 for(const {db} of [a,b]){
   assert.deepEqual(collectSyncOps(db,[...ids,item.token]).map(x=>x.id),[item.token]);
   assert.equal(db.sync.pendingSyncCounts().clearPending,0);
 }
});
for(const sequence of ['once','repeat'])test('S01 '+sequence+' mismatched digest and extra local rating cannot authorize clearing',async t=>{
 const {A,B,id,ids,sync,finish}=await prepare(t,true,sequence);
 await sync();
 const [group]=await A.call('syncClearRatings');
 await A.call('syncChooseRatings',{cardId:id,choice:'discard',token:group.token});
 const [proof]=(await A.call('syncHistoryExchange',{kind:'decisions',offset:0})).items;
 await B.call('syncHistoryExchange',{kind:'decisions',items:[{...proof,digest:'a'.repeat(64)}]});
 assert.equal((await B.call('syncOps',{ids})).length,2);
 await B.call('reviewStart',{mode:'cards'});
 const {item,sessionId}=await B.call('reviewFocus',{id,mode:'cards'});
 await B.call('reviewGrade',{sessionId,revision:item.revision,token:item.token,rating:3});
 await B.call('reviewStop',{mode:'cards'});
 await B.call('syncHistoryExchange',{kind:'decisions',items:[proof]});
 const [,b]=await finish();
 assert.equal(collectSyncOps(b.db,[...ids,item.token]).length,3);
 assert.deepEqual(collectClearMarkers(b.db),[]);
});

test('S01 failed marker persistence rolls back and older clear leaves only its digest',async t=>{
 const {id,finish}=await prepare(t,false);
 const [a,b]=await finish();
 const {applyClearMarkers}=require('../dist/storage-test.cjs');
 const markers=collectClearMarkers(a.db);
 const before=b.db.query('SELECT * FROM review_log').all();
 b.db.db.exec("CREATE TRIGGER reject_marker BEFORE INSERT ON settings WHEN NEW.key GLOB 'clearMarker:*' BEGIN SELECT RAISE(IGNORE); END");
 assert.throws(()=>applyClearMarkers(b.db,markers));
 assert.deepEqual(b.db.query('SELECT * FROM review_log').all(),before);
 b.db.db.exec('DROP TRIGGER reject_marker');
 assert.equal(applyClearMarkers(b.db,markers).applied,1);
 b.s.clearMemoryHistory(id);
 assert.match(b.db.getSetting('clearMarker:'+markers[0].clearId),/^[a-f0-9]{64}$/);
 assert.equal(applyClearMarkers(b.db,markers).applied,0);
 assert.equal(b.db.sync.pendingSyncCounts().clearDisputes,0);
 assert.equal(collectClearMarkers(b.db).length,1);
});

// 两次清除之间没有新增事件时，未见前一次清除的库也要能核对共同历史。
for (const reverse of [false, true]) {
  test('连续清除与离线同源库双向重连，旧编号不回流，先发端反转 ' + reverse, async t => {
    const { id, old, sync, finish, first } = await prepare(t, false, 'repeat');
    await sync(reverse);
    await sync(!reverse);
    await sync(reverse);
    const [a, b] = await finish();
    const [marker] = collectClearMarkers(a.db);
    assert.equal(marker.previous, first.clearId);
    assert.ok(marker.continuity);
    assert.deepEqual(collectClearMarkers(b.db), [marker]);
    const { applyClearMarkers } = require('../dist/storage-test.cjs');
    for (const { db } of [a, b]) {
      assert.equal(db.query('SELECT count(*) n FROM review_log WHERE node_id=?').get(id).n, 0);
      assert.deepEqual(collectSyncOps(db, [old]), []);
      assert.equal(db.query('SELECT count(*) n FROM study_operations WHERE node_id=?').get(id).n, 1);
      assert.match(db.getSetting('clearMarker:' + first.clearId), /^[a-f0-9]{64}$/);
      assert.equal(db.getSetting('clearOriginHash:' + first.clearId), null);
      assert.doesNotMatch(JSON.stringify(marker), /stability|difficulty|before_state|after_state/);
      assert.deepEqual(applyClearMarkers(db, [first]), { applied: 0, deferred: 0, disputed: 0 });
      assert.equal(db.sync.pendingSyncCounts().clearPending, 0);
      assert.equal(db.sync.pendingSyncCounts().clearDisputes, 0);
    }
  });
}

test('漏收上一次清除后，另一端新增的评价保持待决，不被连续清除覆盖', async t => {
  const { id, old, sync, finish, ids } = await prepare(t, true, 'repeat');
  await sync();
  await sync(true);
  const [a, b] = await finish();
  assert.equal(collectClearMarkers(b.db).length, 0);
  assert.equal(b.db.sync.pendingSyncCounts().clearPending, 1);
  assert.deepEqual(b.db.query('SELECT event_id FROM review_log WHERE node_id=? ORDER BY rowid').all(id)
    .map(row => row.event_id), [old, ...ids]);
  assert.equal(a.db.query('SELECT count(*) n FROM review_log WHERE node_id=?').get(id).n, 0);
});

test('连续清除之间有新评价时，不生成跳过上一次清除的凭据', async t => {
  const { sync, finish } = await prepare(t, false, 'graded');
  await sync();
  const [a, b] = await finish();
  assert.equal(collectClearMarkers(a.db)[0].continuity, undefined);
  assert.equal(collectClearMarkers(b.db).length, 0);
  assert.equal(b.db.query('SELECT count(*) n FROM review_log').get().n, 1);
});

test('清除摘要与卡片、代次、时间及接收库历史绑定，缺失或变动时不执行', async t => {
  const { id, finish, first } = await prepare(t, false, 'repeat');
  const [a, b] = await finish();
  const [marker] = collectClearMarkers(a.db);
  const { applyClearMarkers } = require('../dist/storage-test.cjs');
  assert.ok(marker.continuity);
  const { continuity, ...legacy } = marker;
  for (const other of [legacy, { ...marker, at: marker.at + 1 }, { ...marker, digest: 'a'.repeat(64) },
    { ...marker, continuity: { ...continuity, receipt: 'a'.repeat(64) } },
    { ...marker, continuity: { ...continuity, proof: 'a'.repeat(64) } }]) {
    assert.throws(() => b.db.transaction(() => {
      assert.equal(applyClearMarkers(b.db, [other]).applied, 0);
      assert.equal(b.db.query('SELECT count(*) n FROM review_log').get().n, 1);
      throw Error('回滚本次合成输入');
    }), /回滚本次合成输入/);
  }
  b.db.db.exec("CREATE TRIGGER reject_receipt BEFORE INSERT ON settings WHEN NEW.key='clearMarker:" +
    first.clearId + "' BEGIN SELECT RAISE(IGNORE); END");
  assert.throws(() => applyClearMarkers(b.db, [marker]));
  b.db.db.exec('DROP TRIGGER reject_receipt');
  assert.equal(b.db.query('SELECT count(*) n FROM review_log').get().n, 1);
  assert.equal(collectClearMarkers(b.db).length, 0);
  assert.equal(applyClearMarkers(b.db, [first]).applied, 1);
  assert.equal(applyClearMarkers(b.db, [marker]).applied, 1);
  assert.equal(collectClearMarkers(b.db)[0].cardId, id);
  assert.deepEqual(applyClearMarkers(b.db, [legacy]), { applied: 0, deferred: 0, disputed: 0 });
});


test('连续清除收到矛盾凭据或待决分支时保留本地历史，旧端缺字段后补发可以核对', async t => {
  const { finish, first, old } = await prepare(t, false, 'repeat');
  const [a, b] = await finish();
  const { applyClearMarkers } = require('../dist/storage-test.cjs');
  const [marker] = collectClearMarkers(a.db);
  const { continuity, ...legacy } = marker;
  const conflicting = { ...marker, continuity: { ...continuity, proof: 'b'.repeat(64) } };
  const sibling = { ...first, clearId: 'clear:' + require('node:crypto').randomUUID() };
  for (const packets of [[[conflicting, marker]], [[conflicting], [marker]], [[sibling], [marker]]]) {
    assert.throws(() => b.db.transaction(() => {
      for (const items of packets) assert.equal(applyClearMarkers(b.db, items).applied, 0);
      assert.deepEqual(collectClearMarkers(b.db), []);
      assert.equal(b.db.query('SELECT event_id FROM review_log').get().event_id, old);
      throw Error('回滚待决分支');
    }), /回滚待决分支/);
  }
  assert.equal(applyClearMarkers(b.db, [legacy]).deferred, 1);
  assert.equal(applyClearMarkers(b.db, [marker]).applied, 1);
  assert.deepEqual(collectClearMarkers(b.db), [marker]);
  assert.equal(b.db.sync.pendingSyncCounts().clearPending, 0);
});

test('两次归零间修改默认优先度，漏收第一次的离线端按最后一次恢复为 10',async t=>{
 const {id,sync,finish,first}=await prepare(t,false,'custom');
 assert.equal(first.resetPriority,8);
 await sync();await sync(true);
 for(const {db} of await finish()){
   assert.equal(db.getNode(id).priority,10);
   const [marker]=collectClearMarkers(db);
   assert.equal(marker.resetPriority,10);
   assert.ok(marker.continuity);
   assert.equal(db.sync.pendingSyncCounts().clearPending,0);
 }
});
