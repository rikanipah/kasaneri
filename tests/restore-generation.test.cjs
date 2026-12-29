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

test('整库回溯保留本机连接并关闭普通同步，缺少本机配置时也不自动开启',async t=>{
 const root=fs.mkdtempSync(join(tmpdir(),'kn-local-rewind-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:4}));
 const source=join(root,'source');
 const {repository:initial}=await openLibraryV48(source,join(root,'upgrades'));
 try{
 initial.setSetting('syncSettings',{enabled:true,startEnabled:true,port:38901,peers:['127.0.0.1:38901']});
 initial.setSetting('syncDeviceName','source');
 }finally{initial.close()}
 const snap=await writeSnapshot(source,join(root,'backup'));
 const connection={port:38902,peers:['127.0.0.1:38902']};
 for(const [i,saved] of [undefined,{...connection,enabled:true,startEnabled:true},{...connection,enabled:true},{...connection,startEnabled:false}].entries()){
 const live=join(root,'target'+i),local=new Repository(live);
 try{
 local.setSetting('syncDeviceName','local');
 if(saved)local.setSetting('syncSettings',saved);
 }finally{local.close()}
 await restoreSnapshot(snap,live,async()=>{});
 const restored=new Repository(live);
 try{
 const config=restored.getSetting('syncSettings');
 assert.equal(config?.startEnabled,false);
 assert.ok(!config.enabled);
 assert.deepEqual(config.peers,saved?connection.peers:[]);
 if(saved)assert.equal(config.port,connection.port);
 assert.equal(restored.getSetting('syncDeviceName'),'local');
 }finally{restored.close()}
 }
});

test('回溯保留当前设置设备标识，外来快照和操作前存档都不能替换它',async t=>{
 const {createArchive,unpackArchive}=require('../dist/storage-test.cjs');
 const root=fs.mkdtempSync(join(tmpdir(),'kn-device-rewind-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:4}));
 const open=async(dir,run)=>{
  const {repository:db}=await openLibraryV48(dir,join(root,'upgrades'));
  try{return run(db);}finally{db.close();}
 };
 const source=join(root,'source'),live=join(root,'live'),fresh=join(root,'fresh');
 const foreign=await open(source,db=>db.localSettingsDeviceId('source-device'));
 const current=await open(live,db=>db.localSettingsDeviceId('target-device'));
 const snap=await writeSnapshot(source,join(root,'backup'));
 const before=await createArchive(live,'restore');
 await restoreSnapshot(snap,live,async()=>{});
 assert.equal(await open(live,db=>db.localSettingsDeviceId()),current);
 await unpackArchive(live,before.id,async folder=>{
  const copy=new (require('node:sqlite').DatabaseSync)(join(folder,'library','library.sqlite'),{readOnly:true});
  try{assert.equal(copy.prepare("SELECT count(*) n FROM settings WHERE key='settingsLocalDeviceId'").get().n,0);}finally{copy.close();}
  await restoreSnapshot(folder,live,async()=>{});
 });
 assert.equal(await open(live,db=>db.localSettingsDeviceId()),current);
 await open(fresh,db=>db.query("DELETE FROM settings WHERE key='settingsLocalDeviceId'").run());
 await restoreSnapshot(snap,fresh,async()=>{});
 assert.notEqual(await open(fresh,db=>db.localSettingsDeviceId()),foreign);
 assert.equal(await open(source,db=>db.localSettingsDeviceId()),foreign);
});
