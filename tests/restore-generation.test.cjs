const {test}=require('node:test'),assert=require('node:assert/strict');
const {Worker}=require('node:worker_threads'),{once}=require('node:events');
const fs=require('node:fs'),{resolve,join}=require('node:path'),{tmpdir}=require('node:os');
const {openLibraryV48,DatabaseClient,createSyncHttpServer,createSyncRequestVerifier,runSyncWithPeer,
 writeSnapshot,restoreSnapshot,syncPeerPost,Repository}=require('../dist/storage-test.cjs');

test('整库回溯后双向拦截旧库，重开、同源恢复、再次回溯和新改动同步', {timeout:60000},async t=>{
 const root=fs.mkdtempSync(join(tmpdir(),'kn-rewind-')),left=join(root,'A'),right=join(root,'B');
 const clients=new Map();
 async function close(dir){await clients.get(dir)?.close();clients.delete(dir)}
 t.after(async()=>{for(const dir of clients.keys())await close(dir)});
 const {repository:db}=await openLibraryV48(left,join(root,'backup'),Date.now());
 const id=db.create({kind:'topic',title:'基线',content:'快照正文',parentId:db.ensureDefaultFolder()}).node.id;
 db.close();
 fs.cpSync(left,right,{recursive:true});
 const snap=await writeSnapshot(left,join(root,'backup'));
 const local={syncDeviceName:'PC-B',syncSettings:{startEnabled:false,peers:[]},backupSettings:{enabled:false,folder:'PC-B'}};
 const old=new Repository(right);
 for(const [key,value] of Object.entries(local))old.setSetting(key,value);
 old.remove(id);old.close();
 const other=await writeSnapshot(right,join(root,'backup'));
 async function restore(dir,src=snap){return restoreSnapshot(src,dir,()=>close(dir))}
 async function open(dir){
   if(!clients.has(dir)){
     const c=new DatabaseClient(new Worker(resolve('dist/worker.cjs'),{workerData:{libraryDir:dir,contentSync:true,expectedSchema:48}}),()=>{});
     clients.set(dir,c);await c.ready;
   }
   const c=clients.get(dir);return c.request.bind(c);
 }
 const secret='isolated-local-only',version='test',noop=()=>{};
 async function round(from,to,blocked){
   const send=await open(from),receive=await open(to),seen=[];
   const server=createSyncHttpServer({requirePriorityScale:true,contentSync:true,passphrase:()=>secret,
     verify:createSyncRequestVerifier(':memory:'),waitForDatabase:async()=>{},getVersion:()=>version,deviceId:'dest',
     call:(action,input)=>{seen.push(action);return receive(action,input)},
     promoteLegacyDecisions:async()=>{},writeConflicts:async()=>{},onError:noop});
   server.listen(0,'127.0.0.1');await once(server,'listening');
   try{
    const address='127.0.0.1:'+server.address().port;
    const run=()=>runSyncWithPeer({
     identity:{requirePriorityScale:true,deviceId:'origin',deviceName:'origin',passphrase:secret,port:0,getVersion:()=>version},
     contentSync:true,status:{pulled:0,pushed:0,peerBuilds:{},peerVersions:{}},
     state:{call:send,nudgeAddresses:new Set(),reportedPeerVersions:new Map(),contentWaitByDevice:new Map()},
     log:{writeLog:noop,pushSyncLog:noop,getLastLogSignature:()=>'',setLastLogSignature:noop,recordFailure:noop},
     sync:{writeConflicts:async()=>{},promoteLegacyDecisions:async()=>{},saveLastOk:noop,refreshPendingCounts:async()=>{}},
    },address,new AbortController().signal,noop);
    if(blocked){
      await assert.rejects(run,e=>e.status===428);
      for(const path of ['/sync/push','/sync/settings','/sync/content/ids','/sync/clear-history'])
       await assert.rejects(syncPeerPost(address,secret)(path,{version,priorityScale:'ascending-v1',restoreGeneration:'f'.repeat(64)}),e=>e.status===428);
      assert.deepEqual([...new Set(seen)],['syncPriorityScale']);
    }else await run();
   }finally{server.closeAllConnections();await new Promise(r=>server.close(r))}
 }
 const previous=await restore(left);
 assert.ok(fs.existsSync(join(previous,'library.sqlite')));
 await round(left,right,true);await close(left);await round(right,left,true);
 const read=async dir=>(await open(dir))('get',{id});
 assert.equal((await read(left)).content,'快照正文');assert.equal(await read(right),null);
 await restore(right,other);await round(left,right,true);
 await restore(right);
 const restored=new Repository(right);
 try{for(const [key,value] of Object.entries(local))assert.deepEqual(restored.getSetting(key),value)}
 finally{restored.close()}
 await round(left,right,false);
 const a=await open(left);await a('save',{id,revision:(await read(left)).revision,content:'恢复后的编辑',answer:''});
 await round(right,left,false);assert.equal((await read(right)).content,'恢复后的编辑');
 await restore(left);await round(right,left,true);await restore(right);await round(left,right,false);
 assert.equal((await read(left)).content,'快照正文');
});
