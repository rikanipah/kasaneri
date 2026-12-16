const {test} = require('node:test');
const assert = require('node:assert/strict');
const {Worker} = require('node:worker_threads');
const {once} = require('node:events');
const {mkdtempSync,rmSync,cpSync} = require('node:fs');
const {tmpdir} = require('node:os');
const {join,resolve} = require('node:path');
const {openLibraryV48,DatabaseClient,createSyncHttpServer,createSyncRequestVerifier,runSyncWithPeer} = require('../dist/storage-test.cjs');

async function prepare(t){
  const root=mkdtempSync(join(tmpdir(),'deck-sync-http-'));
  const left=join(root,'left'),right=join(root,'right'),clients=[];
  t.after(async()=>{
    for(const client of clients) await client.close();
    rmSync(root,{recursive:true,force:true});
  });
  const {repository:db}=await openLibraryV48(left,join(root,'backup'),Date.now());
  const ids=[];
  try{
    for(let i=0;i<125;i++){
      ids.push(db.zones.createContainer('review','共享牌组 '+i));
    }
  }finally{db.close();}
  cpSync(left,right,{recursive:true});
  async function open(libraryDir){
    const worker=new Worker(resolve('dist/worker.cjs'),{workerData:{libraryDir,expectedSchema:48,locale:'en'}});
    const client=new DatabaseClient(worker,()=>{});
    clients.push(client);
    await client.ready;
    return client.request.bind(client);
  }
  const A=await open(left),B=await open(right);
  async function sync(reverse=false){
    const [send,receive,deviceId,remote]=reverse?[B,A,'B','A']:[A,B,'A','B'];
    const errors=[],pages=[];
    const secret='loopback-only-deck-settings',version='0.9.0',noop=()=>{};
    const server=createSyncHttpServer({
      requirePriorityScale:true,contentSync:false,passphrase:()=>secret,verify:createSyncRequestVerifier(':memory:'),
      waitForDatabase:async()=>{},getVersion:()=>version,deviceId:remote,
      call:async(action,input)=>{
        if(action==='syncSettingsReceive'&&input.deckSettings===1&&input.snapshots.length)pages.push(input.snapshots.length);
        return receive(action,input);
      },
      promoteLegacyDecisions:async()=>{},writeConflicts:async()=>{},onError:e=>errors.push(e)
    });
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    try{
      await runSyncWithPeer({
        identity:{requirePriorityScale:true,deviceId,deviceName:deviceId,passphrase:secret,port:0,getVersion:()=>version},
        contentSync:false,status:{pulled:0,pushed:0,peerBuilds:{},peerVersions:{}},
        state:{call:send,nudgeAddresses:new Set(),reportedPeerVersions:new Map(),contentWaitByDevice:new Map()},
        log:{writeLog:noop,pushSyncLog:noop,getLastLogSignature:()=>'',setLastLogSignature:noop,recordFailure:(...args)=>errors.push(args)},
        sync:{writeConflicts:async()=>{},promoteLegacyDecisions:async()=>{},saveLastOk:noop,refreshPendingCounts:async()=>{}},
      },'127.0.0.1:'+server.address().port,new AbortController().signal,noop);
    }finally{server.closeAllConnections();await new Promise(r=>server.close(r));}
    assert.deepEqual(errors,[]);
    return pages;
  }
  return {A,B,sync,ids};
}

test('签名 HTTP 双 Worker 按牌组分包，拒绝过期选择，覆盖与恢复继承均能反向回传',{timeout:60000},async t=>{
  const {A,B,sync,ids}=await prepare(t);
  const save=(call,folderId,overrides)=>call('deckConfigSave',{folderId,overrides});
  const read=(call,folderId)=>call('deckConfig',{folderId});
  const [id,reset]=ids;
  for(const folderId of ids)await save(A,folderId,{newPerDay:11});
  await save(A,reset,null);
  await save(B,reset,{newPerDay:51});
  const pages=await sync();
  assert.ok(pages.length>=2);
  assert.equal(pages.reduce((a,b)=>a+b,0),ids.length);
  assert.equal((await read(B,ids.at(-1))).effective.newPerDay,11);
  assert.equal((await read(B,reset)).effective.newPerDay,51);
  const [initial]=await A('syncSettingsConflicts');
  assert.equal(initial.local.value,null);
  assert.equal(initial.remote.value.newPerDay,51);
  await A('syncSettingsResolve',{key:initial.key,choice:'local'});
  await sync(true);
  assert.equal((await read(B,reset)).overrides?.newPerDay,undefined);
  assert.deepEqual(await B('syncSettingsConflicts'),[]);
  await save(A,id,{newPerDay:13});
  await save(B,id,{newPerDay:17});
  await sync();
  const [stale]=await A('syncSettingsConflicts');
  assert.equal(stale.local.value.newPerDay,13);
  assert.equal(stale.remote.value.newPerDay,17);
  await save(B,id,{newPerDay:19});
  await sync(true);
  await assert.rejects(A('syncSettingsResolve',{key:stale.key,choice:'remote'}));
  assert.equal((await read(A,id)).effective.newPerDay,13);
  const disputes=await A('syncSettingsConflicts');
  assert.equal(disputes.length,1);
  assert.equal(disputes[0].remote.value.newPerDay,19);
  await A('syncSettingsResolve',{key:disputes[0].key,choice:'remote'});
  await sync();await sync(true);
  for(const call of [A,B]){
    assert.deepEqual(await call('syncSettingsConflicts'),[]);
    assert.equal((await read(call,id)).effective.newPerDay,19);
  }
});
