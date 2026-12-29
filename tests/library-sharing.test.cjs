/** 本机回环双端：真实共享控制、目录选择、空库 Worker 与前台会话路由。 */
const assert=require('node:assert/strict');
const {test}=require('node:test');
const {randomUUID}=require('node:crypto');
const fs=require('node:fs'),os=require('node:os'),net=require('node:net');
const {join,resolve}=require('node:path');
const {once}=require('node:events');
const {Worker}=require('node:worker_threads');
const {DatabaseClient,createSyncService,createSharingHost,readLibraryRegistry,setActiveLibrary,createLibraryEntry,Repository,syncPeerPost}=require('../dist/storage-test.cjs');

async function setup(t,strict=false,channels={}){
 const root=fs.mkdtempSync(join(os.tmpdir(),'kn-share-'));
 const secret=randomUUID();
 const services=[],clients=[];
 const listen=net.Server.prototype.listen;
 t.mock.method(net.Server.prototype,'listen',function(options,...args){
   return listen.call(this,typeof options==='object'?{...options,host:'127.0.0.1'}:options,...args);
 });
 t.after(async()=>{for(const service of services)await service.suspend();for(const c of clients)await c.close();fs.rmSync(root,{recursive:true,force:true})});
 async function make(name){
  const stateDir=join(root,name,'state'),dataDir=join(root,name,'data'),parent=join(root,name,'chosen');
  fs.mkdirSync(parent,{recursive:true});
  const registry=()=>readLibraryRegistry(stateDir);
  const current=()=>registry().libraries.find(x=>x.id===registry().activeId);
  const probe=net.createServer();probe.listen(0,'127.0.0.1');await once(probe,'listening');
  const port=probe.address().port;
  await new Promise(done=>probe.close(done));
  const address='127.0.0.1:'+port;
  const handlers=new Map();
  let service,pick=()=>parent;
  const sharing=createSharingHost({stateDir,dataDir,baseDir:resolve('dist'),pick:async()=>pick(),isBusy:()=>false});
  const counts=[];
  let client;
  async function connect(path){
   client=new DatabaseClient(new Worker(resolve('dist/worker.cjs'),{workerData:{libraryDir:path,contentSync:true,...(strict?{expectedSchema:48}:{})}}),()=>{});
   clients.push(client);await client.ready;return client;
  }
  const call=async(action,payload)=>{
   if(action==='settingGet'){
    if(payload.key==='syncSettings')return {startEnabled:true,port,peers:[]};
    if(payload.key==='syncSecret')return {pass:Buffer.from(secret).toString('base64')};
    return null;
   }
   if(client)return client.request(action,payload);
   if(action==='syncPriorityScale')return 'ascending-v1';
   if(action==='syncPendingCounts')return {dirty:0,staged:0,pending:0};
   if(action==='syncReplayPending'||action==='syncSettingsReceive')return {applied:[],conflicts:[]};
   if(action==='syncIdsAll')return payload?.digestOnly?'same':{ids:[]};
   if(action==='syncContentGc')return {versions:0};
   if(action==='syncContentList'){counts.push(current().sharedId);return {entries:[],lastSeq:0,more:false}}
   return [];
  };
  const invoke=(key,payload,sender='manager')=>handlers.get('sync:'+key)({sender},payload);
  async function start(){
   registry();
   service=createSyncService({stateDir,dataDir,sharing,call,restore:channels[name],contentSync:true,requirePriorityScale:strict,libraryId:()=>current().id,
    libraryRoot:()=>current().path,isLibrarySyncEnabled:()=>current().syncEnabled!==false,
    isMainWindow:s=>s==='main',isSyncWindow:s=>s==='manager',isEditingElsewhere:()=>false,
    isDatabaseRunning:()=>true,waitForDatabase:async()=>{},getVersion:()=>'test',writeLog:()=>{}});
   services.push(service);service.registerIpc({handle:(k,f)=>handlers.set(k,f)});
   await service.loadSettings();
  }
  await start();
  const id=(await invoke('status',{light:true})).deviceId;
  const shares=(action='list',extra={})=>invoke('shares',{action,...extra});
  const device={deviceId:id,name,addresses:[address]};
  return {name,id,stateDir,dataDir,parent,connect,async disconnect(){await client.close();client=undefined},address,counts,device,invoke,shares,registry,current,
   pick:fn=>{pick=fn},stop:()=>service.suspend(),start,async restart(){await service.suspend();await start()},
   async switchTo(id){await service.suspend();setActiveLibrary(stateDir,id);await service.loadSettings()},
   pair:device=>invoke('devices',{action:'add',device}),
   invite:(other,sharedId=current().sharedId)=>shares('invite',{deviceId:other.id,sharedId})};
 }
 const a=await make('A'),b=await make('B');
 await a.pair(b.device);await b.pair(a.device);
 return {a,b,secret};
}

test('duplicate invite survives restart, cancel and reject leave all libraries untouched',async t=>{
 const {a,b}=await setup(t);
 await assert.rejects(a.invoke('shares',{action:'list'},'main'));
 const [offer]=await a.invite(b);
 assert.equal(offer.queued,false);
 assert.equal((await a.invite(b)).length,1);
 await b.restart();
 assert.equal((await b.shares())[0].inviteId,offer.inviteId);
 b.pick(()=>undefined);
 const accept=()=>b.shares('accept',{inviteId:offer.inviteId,name:'Study'});
 assert.equal((await accept())[0].status,'pending');
 assert.equal(b.registry().libraries.length,1);
 await b.shares('reject',{inviteId:offer.inviteId});
 assert.equal((await a.shares())[0].status,'rejected');
 await assert.rejects(accept());
 const next=(await a.invite(b)).at(-1);
 assert.notEqual(next.inviteId,offer.inviteId);
 await a.shares('revoke',{inviteId:next.inviteId});
 assert.equal((await b.shares()).at(-1).status,'revoked');
 assert.equal(b.registry().libraries.length,1);
});
test('a new library adopts only the confirmed ID, cannot overwrite a namesake, and revocation stops both directions',async t=>{
 const {a,b,secret}=await setup(t);
 const [inv]=await a.invite(b);
 const accept=name=>b.shares('accept',{inviteId:inv.inviteId,name});
 const existing=join(b.parent,'AlreadyHere');fs.mkdirSync(existing);fs.writeFileSync(join(existing,'note'),'keep');
 await accept('AlreadyHere');
 assert.equal(fs.readFileSync(join(existing,'note'),'utf8'),'keep');
 // 依据 `md/对齐/00-总则与术语.md` 第 0.1 节第 10 项：重名从 (2) 起取首个可用编号。
 const incoming=b.registry().libraries.find(r=>r.name==='AlreadyHere(2)');
 assert.equal(incoming.sharedId,inv.sharedId);
 assert.equal(incoming.path,join(b.parent,'AlreadyHere(2)'));
 assert.equal(JSON.parse(fs.readFileSync(join(incoming.path,'.kasaneri-identity.json'),'utf8')).sharedId,inv.sharedId);
 const db=new Repository(join(incoming.path,'library'));
 try{
  assert.equal(Buffer.from(db.getSetting('syncSecret').pass,'base64').toString(),secret);
  assert.deepEqual(db.getSetting('syncSettings').peers,[]);
 }finally{db.close()}
 assert.equal((await a.shares())[0].status,'accepted');
 const read=(from,to)=>syncPeerPost(to.address,secret)('/sync/content/ids',{share:{deviceId:from.id,targetId:to.id,sharedId:inv.sharedId,inviteId:inv.inviteId},data:{since:0}});
 await assert.rejects(read(a,b),{status:403});
 await b.switchTo(incoming.id);
 await a.restart();
 assert.deepEqual((await a.invoke('status',{light:true})).config.peers,[{name:'B',address:b.address}]);
 assert.deepEqual((await read(a,b)).entries,[]);
 assert.deepEqual((await read(b,a)).entries,[]);
 await b.shares('revoke',{inviteId:inv.inviteId});
 assert.equal((await a.shares())[0].status,'revoked');
 await assert.rejects(read(a,b),{status:403});
 await assert.rejects(read(b,a),{status:403});
 assert.deepEqual((await a.invoke('status',{light:true})).config.peers,[]);
 assert.equal(fs.existsSync(join(incoming.path,'library','library.sqlite')),true);
});
test('offline delivery retries after restart, sharing a second library never selects the first',async t=>{
 const {a,b}=await setup(t);
 const other=createLibraryEntry(a.stateDir,a.dataDir,'Other').created;
 await b.stop();
 const [queued]=await a.invite(b,other.sharedId);
 assert.equal(queued.queued,true);
 await b.start();await a.restart();
 await a.shares('retry');
 const [pending]=await b.shares();
 assert.equal(pending.sharedId,other.sharedId);
 await b.shares('accept',{inviteId:pending.inviteId,name:'DifferentName'});
 assert.deepEqual((await a.invoke('status',{light:true})).config.peers,[]);
 await a.switchTo(other.id);
 assert.equal((await a.invoke('status',{light:true})).config.peers.length,1);
 await a.invoke('devices',{action:'pause',deviceId:b.id});
 assert.equal((await a.invoke('status',{light:true})).config.peers.length,0);
 await a.invoke('devices',{action:'remove',deviceId:b.id});
 assert.equal((await a.shares())[0].status,'revoked');
});
test('an invitation canceled while the folder picker is open does not create a library',async t=>{
 const {a,b}=await setup(t);
 const [inv]=await a.invite(b);
 let finish;
 b.pick(()=>new Promise(resolve=>{finish=resolve}));
 const landing=b.shares('accept',{inviteId:inv.inviteId,name:'NotCreated'});
 await a.shares('revoke',{inviteId:inv.inviteId});
 finish(b.parent);
 await assert.rejects(landing);
 assert.equal(fs.existsSync(join(b.parent,'NotCreated')),false);
 assert.equal(b.registry().libraries.length,1);
});

test('desktop sync:now transfers a real Worker card after acceptance and stops after revocation',async t=>{
 const {a,b}=await setup(t);
 const [inv]=await a.invite(b);
 const sourcePath=join(a.dataDir,'library');
 const db=new Repository(sourcePath);
 try{
  db.importData([{id:'10',kind:'folder',parentId:null,sourceId:null,title:'Deck',content:'',answer:'',position:1,anchor:null},
   {id:'20',parentId:'10',sourceId:null,kind:'material',title:'Shared',content:'Fixture',answer:'',position:1,anchor:null}],'fixture');
 }finally{db.close()}
 const left=await a.connect(sourcePath);
 await left.request('syncContentList',{after:null});
 await b.shares('accept',{inviteId:inv.inviteId,name:'Study'});
 const incoming=b.registry().libraries.find(r=>r.sharedId===inv.sharedId);
 await b.switchTo(incoming.id);
 const right=await b.connect(join(incoming.path,'library'));
 const result=await b.invoke('now',undefined,'main');
 assert.equal(result.status.okPeers,1,JSON.stringify(result.status.peers));
 assert.equal((await right.request('get',{id:'20'})).title,'Shared');
 // 第一轮已读完对方正文，此时对方再改名。第二次立即同步必须包含点击前的新版本。
 const applied=Promise.withResolvers(),release=Promise.withResolvers();
 const request=right.request.bind(right);
 const hook=t.mock.method(right,'request',async(action,payload)=>{
  const answer=await request(action,payload);
  if(action==='syncContentApply'){
   applied.resolve();
   await release.promise;
  }
  return answer;
 });
 const first=b.invoke('now',undefined,'main');
 try{
  await Promise.race([applied.promise,first.then(()=>assert.fail('未完成正文拉取'))]);
  await left.request('rename',{id:'20',title:'Latest'});
  const second=b.invoke('now',undefined,'main');
  release.resolve();
  await Promise.all([first,second]);
 }finally{
  release.resolve();
  hook.mock.restore();
 }
 assert.equal((await right.request('get',{id:'20'})).title,'Latest');
 await a.shares('revoke',{inviteId:inv.inviteId});
 await left.request('rename',{id:'20',title:'Private'});
 await b.invoke('now',undefined,'main');
 assert.equal((await right.request('get',{id:'20'})).title,'Latest');
});
test('long invitation history compacts without dropping active authorization or reusing existing data',async t=>{
 const {a,b}=await setup(t);
 const [inv]=await a.invite(b);
 const existing=createLibraryEntry(b.stateDir,b.dataDir,'Local',b.parent,inv.sharedId).created;
 const note=join(existing.path,'keep');fs.writeFileSync(note,'untouched');
 await assert.rejects(b.shares('accept',{inviteId:inv.inviteId,existingId:'default',name:'Local'}));
 await b.shares('accept',{inviteId:inv.inviteId,existingId:existing.id,name:'Local'});
 assert.equal(fs.readFileSync(note,'utf8'),'untouched');
 await a.stop();
 const file=join(a.stateDir,'sync-shares.json');
 const state=JSON.parse(fs.readFileSync(file,'utf8'));
 const expired=randomUUID();
 const stale=Array.from({length:2000},()=>({...inv,sharedId:expired,inviteId:randomUUID(),status:'revoked',queued:false}));
 state.rows.push(...stale);fs.writeFileSync(file,JSON.stringify(state));
 await a.start();
 const begin=performance.now();
 for(let i=0;i<100;i++)assert.equal((await a.invoke('status',{light:true})).config.peers.length,1);
 t.diagnostic('2001-record fixture, 100 status reads: '+(performance.now()-begin).toFixed(1)+' ms');
 await a.shares('revoke',{inviteId:inv.inviteId});
 const remaining=await a.shares();
 assert.ok(remaining.length<=66);
 assert.equal(remaining.find(row=>row.inviteId===inv.inviteId).status,'revoked');
 t.diagnostic('After compaction: '+remaining.length+' records');
});

test('整库回溯核对按设备和授权保存，离线重开、再次回溯与撤销共享不沿用旧结论',async t=>{
 const {openLibraryV48,writeSnapshot,restoreSnapshot}=require('../dist/storage-test.cjs');
 const {a,b,secret}=await setup(t,true);
 const [inv]=await a.invite(b);
 await b.shares('accept',{inviteId:inv.inviteId,name:'Study'});
 const incoming=b.registry().libraries.find(r=>r.sharedId===inv.sharedId);
 await b.switchTo(incoming.id);
 const left=join(a.dataDir,'library'),right=join(incoming.path,'library');
 for(const dir of [left,right]){
   const {repository}=await openLibraryV48(dir,join(a.parent,'upgrade'),Date.now());
   repository.close();
 }
 const snap=await writeSnapshot(left,a.parent);
 await restoreSnapshot(snap,left,async()=>{});
 await a.connect(left);await b.connect(right);
 await a.restart();await b.restart();
 const checks=async peer=>(await peer.invoke('status',{light:true})).status.restoreChecks;
 const first=await checks(a);
 assert.equal(first.sharedId,inv.sharedId);
 assert.match(first.generation,/^[a-f0-9]{64}$/);
 await b.invoke('now',undefined,'main');
 assert.equal((await checks(b)).generation,null);
 assert.equal((await checks(b)).peers[0].matched,false);
 assert.equal((await checks(a)).peers[0].matched,false);
 await b.stop();await b.disconnect();
 await restoreSnapshot(snap,right,async()=>{});
 await b.connect(right);await b.start();
 const result=await b.invoke('now',undefined,'main');
 assert.equal(result.status.okPeers,1,JSON.stringify(result.status.peers));
 for(const [peer,other] of [[a,b],[b,a]]){
   const saved=await checks(peer);
   assert.equal(saved.generation,first.generation);
   assert.equal(saved.peers.length,1);
   assert.equal(saved.peers[0].inviteId,inv.inviteId);
   assert.equal(saved.peers[0].deviceId,other.id);
   assert.equal(saved.peers[0].matched,true);
 }
 const data={version:'test',priorityScale:'ascending-v1',deviceId:b.id,restoreGeneration:'f'.repeat(64)};
 const route={sharedId:inv.sharedId,deviceId:b.id,targetId:a.id,inviteId:randomUUID()};
 await assert.rejects(syncPeerPost(a.address,secret)('/sync/ping',{share:route,data}),{status:403});
 assert.equal((await checks(a)).peers[0].matched,true);
 await b.stop();
 const prior=await checks(a);
 await a.restart();assert.deepEqual(await checks(a),prior);
 await a.stop();await a.disconnect();
 await restoreSnapshot(snap,left,async()=>{});
 await a.connect(left);await a.start();
 assert.notEqual((await checks(a)).generation,first.generation);
 assert.deepEqual((await checks(a)).peers,[]);
 await b.start();
 await a.invoke('now',undefined,'main');
 assert.equal((await checks(a)).peers[0].matched,false);
 assert.equal((await checks(b)).peers[0].matched,false);
 await a.shares('revoke',{inviteId:inv.inviteId});
 await a.restart();assert.deepEqual((await checks(a)).peers,[]);
});

test('离线设备按共享授权接收分块快照，先备份再恢复，重连只同步回溯后的编辑',{timeout:45000},async t=>{
 const {openLibraryV48,writeSnapshot,restoreSnapshot,createRestoreChannel,distributeRestore,saveBeforeRestore,validateSnapshot}=require('../dist/storage-test.cjs');
 const channels={};
 const {a,b}=await setup(t,true,channels);
 const [inv]=await a.invite(b);
 await b.shares('accept',{inviteId:inv.inviteId,name:'Study'});
 const incoming=b.registry().libraries.find(r=>r.sharedId===inv.sharedId);
 await b.switchTo(incoming.id);
 const left=join(a.dataDir,'library'),right=join(incoming.path,'library');
 await a.stop();await b.stop();
 const {repository:db}=await openLibraryV48(left,join(a.parent,'upgrade'),Date.now());
 const card=db.create({kind:'topic',title:'恢复点',content:'快照正文',parentId:db.ensureDefaultFolder()}).node;
 const bytes=require('node:crypto').randomBytes(1250000),asset=require('node:crypto').createHash('sha256').update(bytes).digest('hex');
 fs.mkdirSync(join(left,'assets'),{recursive:true});fs.writeFileSync(join(left,'assets',asset),bytes);
 db.registerAsset({id:asset,filename:'test.bin',mime:'application/octet-stream',size:bytes.length,relativePath:asset});
 db.setSetting('settingsLocalDeviceId','source-device');
 db.setSetting('syncDeviceName','source-PC');
 db.close();
 const snap=await writeSnapshot(left,a.parent);
 const {repository:old}=await openLibraryV48(right,join(b.parent,'upgrade'),Date.now());
 const stale=old.create({kind:'folder',title:'离线旧数据'}).node;
 old.setSetting('settingsLocalDeviceId','receiver-device');
 old.setSetting('syncDeviceName','receiving-PC');old.close();
 for(let n=0;n<2;n++)await restoreSnapshot(snap,left,async()=>{},distributeRestore(inv.sharedId));
 const source=new Repository(left);
 source.save({id:card.id,revision:source.getNode(card.id).revision,content:'恢复后新编辑',answer:''});
 const generation=source.getSetting('localRestoreGeneration');source.close();
 const completed=Promise.withResolvers();
 let backup,blocks=0,offline=true,interruptions=0;
 const sender=createRestoreChannel(()=>left,async()=>assert.fail('旧端不能覆盖新端'),completed.reject);
 channels.A={...sender,read:async(...args)=>{
   if(offline&&args[3]>0){interruptions++;throw Error('offline')}
   blocks++;return sender.read(...args)
 }};
 channels.B=createRestoreChannel(()=>right,async(sharedId,received)=>{
   received.check();
   assert.equal(sharedId,inv.sharedId);
   assert.equal(received.offer.generation,generation);
   const {DatabaseSync}=require('node:sqlite');
   const staged=new DatabaseSync(join(received.folder,'library','library.sqlite'),{readOnly:true});
   try{assert.equal(staged.prepare("SELECT COUNT(*) n FROM settings WHERE key IN ('syncSecret','syncDeviceName','backupSettings','syncSettings','settingsLocalDeviceId')").get().n,0)}finally{staged.close()}
   await b.stop();await b.disconnect();
   await restoreSnapshot(received.folder,right,async()=>{backup=await saveBeforeRestore(right)},distributeRestore(sharedId,received));
   completed.resolve();
 },completed.reject);
 const origin=await a.connect(left);const offlineClient=await b.connect(right);await a.start();await b.start();
 await b.invoke('now',undefined,'main').catch(()=>null);
 assert.ok(interruptions>0);
 assert.equal(backup,undefined);
 assert.equal((await offlineClient.request('get',{id:stale.id})).title,'离线旧数据');
 offline=false;
 const queued=await b.invoke('now',undefined,'main').catch(()=>null);
 if(queued){assert.equal(queued.status.okPeers,0);assert.equal(queued.status.failedPeers,0)}
 await completed.promise;
 assert.ok(blocks>=4);
 const before=new Repository(await validateSnapshot(backup));
 try{assert.equal(before.getNode(stale.id).title,'离线旧数据')}finally{before.close()}
 const restored=new Repository(right);
 try{
   assert.equal(restored.getSetting('localRestoreGeneration'),generation);
   assert.equal(restored.getSetting('syncDeviceName'),'receiving-PC');
   assert.equal(restored.localSettingsDeviceId(),'receiver-device');
   assert.equal(restored.getNode(card.id).content,'快照正文');
   assert.equal(restored.getNode(stale.id),null);
   assert.deepEqual(fs.readFileSync(join(right,'assets',asset)),bytes);
 }finally{restored.close()}
 const client=await b.connect(right);await b.start();
 const result=await b.invoke('now',undefined,'main');
 assert.equal(result.status.okPeers,1,JSON.stringify(result.status.peers));
 assert.equal((await client.request('get',{id:card.id})).content,'恢复后新编辑');
 assert.equal(result.status.restoreChecks.peers[0].matched,true);
 // 两端分别拉取，接收端后续编辑也应能回到发起端。
 await b.stop();await b.disconnect();
 const edit=new Repository(right);
 try{edit.save({id:card.id,revision:edit.getNode(card.id).revision,content:'接收端回传',answer:''})}finally{edit.close()}
 await b.connect(right);await b.start();
 assert.equal((await a.invoke('now',undefined,'main')).status.okPeers,1);
 assert.equal((await origin.request('get',{id:card.id})).content,'接收端回传');
});
test('整库分发拒绝分叉、其他共享库、传输中断、内容损坏和提交前撤销，原库不变',async t=>{
 const {openLibraryV48,writeSnapshot,restoreSnapshot,createRestoreChannel,distributeRestore}=require('../dist/storage-test.cjs');
 const root=fs.mkdtempSync(join(os.tmpdir(),'kn-distribute-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const sharedId=randomUUID(),left=join(root,'left'),right=join(root,'right');
 for(const dir of [left,right]){
   const {repository}=await openLibraryV48(dir,join(root,'upgrade'),Date.now());
   repository.create({kind:'folder',title:dir===left?'来源':'原库'});
   repository.close();
 }
 const snap=await writeSnapshot(left,join(root,'out'));
 await restoreSnapshot(snap,left,async()=>{},distributeRestore(sharedId));
 const generation=JSON.parse(fs.readFileSync(join(left,'recovery.json'))).generation;
 const original=fs.readFileSync(join(right,'library.sqlite'));
 const fail=Promise.withResolvers();
 let revoked=false;
 const channel=createRestoreChannel(()=>left,async(id,r)=>{
   await restoreSnapshot(r.folder,right,async()=>{revoked=true},distributeRestore(id,r));
   fail.reject(Error('unexpected replacement'));
 },fail.resolve);
 assert.equal(await channel.read(randomUUID(),generation,null,0),null);
 assert.equal(await channel.read(sharedId,generation,'f'.repeat(64),0),null);
 assert.equal(await channel.read(sharedId,generation,generation,0),null);
 const read=offset=>channel.read(sharedId,generation,null,offset);
 await assert.rejects(channel.receive(sharedId,null,async offset=>{
   const block=await read(offset);
   block.bytes=(block.bytes[0]==='A'?'B':'A')+block.bytes.slice(1);
   return block;
 },()=>{}));
 let n=0;
 await assert.rejects(channel.receive(sharedId,null,offset=>{if(++n>1)throw Error('offline');return read(offset)},()=>{}),/offline/);
 await channel.receive(sharedId,null,read,commit=>{if(commit&&revoked)throw Error('revoked')});
 assert.match((await fail.promise).message,/revoked/);
 assert.deepEqual(fs.readFileSync(join(right,'library.sqlite')),original);
});

test('两个编辑入口的勾选只形成草稿，保存前双方没有邀请、撤权或队列写入', async t => {
  const { ShareDraft } = require('../dist/storage-test.cjs');
  const { a, b } = await setup(t);
  const library = a.current();
  const device = (await a.invoke('devices', { action: 'list' })).paired[0];
  global.document = {
    createElement: () => ({
      children: [],
      append(...args) {
        this.children.push(...args);
      },
    }),
  };
  t.after(() => delete global.document);
  const bridge = {
    read: async () => [a.registry()],
    devices: cmd => a.invoke('devices', cmd),
    shares: cmd => a.invoke('shares', cmd),
  };
  function stage(rows, byDevice) {
    const draft = new ShareDraft(rows);
    const [box] = draft.option(library, device, byDevice).children;
    box.checked = !box.checked;
    box.onchange();
    return draft;
  }
  const pending = stage([], true);
  stage([], false);
  assert.deepEqual(await a.shares(), []);
  assert.deepEqual(await b.shares(), []);
  await pending.save(bridge);
  await pending.save(bridge);
  const offered = await a.shares();
  assert.equal(offered.length, 1);
  assert.equal((await b.shares())[0].status, 'pending');
  const cancel = stage(offered, false);
  stage(offered, true);
  assert.deepEqual(await a.shares(), offered);
  assert.equal((await b.shares())[0].status, 'pending');
  await cancel.save(bridge);
  assert.equal((await b.shares())[0].status, 'revoked');
  const stale = stage(await a.shares(), true);
  await a.invite(b);
  await assert.rejects(stale.save(bridge), /共享状态/);
  assert.equal((await b.shares()).at(-1).status, 'pending');
});

test('共享保存部分失败后只重试尚未成功的项目', async t => {
  const { ShareDraft } = require('../dist/storage-test.cjs');
  global.document = {
    createElement: () => ({
      children: [],
      append(...args) {
        this.children.push(...args);
      },
    }),
  };
  t.after(() => delete global.document);
  const draft = new ShareDraft([]);
  const libraries = ['one', 'two'].map(id => ({ id, sharedId: id }));
  const device = { deviceId: 'other' };
  for (const library of libraries) {
    const [box] = draft.option(library, device, true).children;
    box.checked = true;
    box.onchange();
  }
  const sent = [];
  const bridge = {
    read: async () => [{ libraries }],
    devices: async () => ({ paired: [device] }),
    shares: async cmd => {
      if (cmd.action === 'list') return [];
      sent.push(cmd.sharedId);
      if (sent.length === 2) throw Error('offline');
      return [];
    },
  };
  await assert.rejects(draft.save(bridge), /已保存 1 项/);
  await draft.save(bridge);
  assert.deepEqual(sent, ['one', 'two', 'two']);
});

test('断联各自强制后，单方向请求也让双方识别分叉并暂停，确认任一方可接续',{timeout:45000},async t=>{
 const {openLibraryV48,createArchive,unpackArchive,restoreSnapshot,createRestoreChannel,distributeRestore}=require('../dist/storage-test.cjs');
 const channels={};
 const {a,b}=await setup(t,true,channels);
 const [inv]=await a.invite(b);
 await b.shares('accept',{inviteId:inv.inviteId,name:'Study'});
 const shared=inv.sharedId,incoming=b.registry().libraries.find(r=>r.sharedId===shared);
 await b.switchTo(incoming.id);
 const dirs=[join(a.dataDir,'library'),join(incoming.path,'library')],machines=[a,b];
 const paused=machines.map(()=>Promise.withResolvers());
 const read=(dir,file)=>JSON.parse(fs.readFileSync(join(dir,file),'utf8'));
 async function initiate(dir){
  const prior=await createArchive(dir,'force');
  await unpackArchive(dir,prior.id,folder=>restoreSnapshot(folder,dir,async()=>{},distributeRestore(shared,undefined,true)));
  return read(dir,'recovery.json');
 }
 const original=[];
 for(const [i,m] of machines.entries()){
  await m.stop();
  const dir=dirs[i],{repository:db}=await openLibraryV48(dir,join(m.parent,'upgrade'));
  try{db.create({kind:'folder',title:'断联'+i})}finally{db.close()}
  original.push((await initiate(dir)).generation);
  channels[m.name]=createRestoreChannel(()=>dir,async()=>assert.fail('未经确认不得覆盖'),paused[i].reject,async id=>{
   assert.equal(id,shared);
   await m.invoke('manage',{action:'pause',libraryId:m.current().id});
   paused[i].resolve();
  });
 }
 assert.notEqual(original[0],original[1]);
 // 只让 B 取 A 的恢复块。不能指望 A 暂停前还有一次反方向请求。
 channels.A.receive=async()=>{return false};
 for(const [i,m] of machines.entries()){await m.connect(dirs[i]);await m.start()}
 await b.invoke('now',undefined,'main').catch(()=>null);
 const timeout=AbortSignal.timeout(15000);
 await Promise.race([Promise.all(paused.map(x=>x.promise)),new Promise((_,reject)=>timeout.addEventListener('abort',()=>reject(Error('未双侧暂停')),{once:true}))]);
 for(const [i,m] of machines.entries()){
  const state=await m.invoke('status',{light:true});
  const row=state.libraries.find(x=>x.sharedId===shared);
  assert.equal(row.phase,'paused');
  assert.match(row.error,/两端都发起过强制同步/);
  assert.equal(read(dirs[i],'recovery.json').generation,original[i]);
  assert.deepEqual(read(dirs[i],'recovery-forks.json').ids,[original[1-i]]);
  await m.stop();await m.disconnect();
 }
 for(const dir of dirs){
  const next=await initiate(dir);
  assert.ok(original.every(id=>next.parents.includes(id)));
 }
});

test('恢复首块未声明强制、属于同一条链或授权已失效时，不登记分叉',{timeout:15000},async t=>{
 const {createRestoreChannel}=require('../dist/storage-test.cjs');
 const root=fs.mkdtempSync(join(os.tmpdir(),'kn-fork-guard-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const sharedId=randomUUID(),generation='a'.repeat(64),from='b'.repeat(64);
 const offer={sharedId,generation,force:true,source:'c'.repeat(64),digest:'d'.repeat(64),size:1,parents:[null],uses:1};
 const save=value=>fs.writeFileSync(join(root,'recovery.json'),JSON.stringify(value));
 save(offer);
 let pauses=0;
 const channel=createRestoreChannel(()=>root,async()=>assert.fail(),assert.fail,async()=>{pauses++});
 const probe=(forceParents,permitted=true)=>channel.read(sharedId,generation,from,0,{forceParents,permitted:()=>permitted});
 assert.equal((await probe(undefined)).bytes,'');
 assert.equal((await probe([generation])).bytes,'');
 assert.equal((await probe([null],false)).bytes,'');
 for(const parents of [[from],['invalid'],Array(257).fill(null),{}])await assert.rejects(probe(parents),/完整性/);
 save({...offer,force:undefined});
 assert.equal(await probe([null]),null);
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(pauses,0);
 assert.equal(channel.forkWarning(sharedId),undefined);
 assert.equal(fs.existsSync(join(root,'recovery-forks.json')),false);
});

test('设备或资料库暂停时仍可勾选并保存共享邀请，不要求先恢复同步', async t => {
  const { ShareDraft } = require('../dist/storage-test.cjs');
  const { a, b } = await setup(t);
  await a.invoke('devices', { action: 'pause', deviceId: b.id });
  await a.invoke('manage', { action: 'pause', libraryId: a.current().id });
  global.document = { createElement: () => ({ children: [], append(...args) { this.children.push(...args); } }) };
  t.after(() => delete global.document);
  const bridge = { read: async () => [a.registry()], devices: cmd => a.invoke('devices', cmd), shares: cmd => a.invoke('shares', cmd) };
  const draft = new ShareDraft([]);
  const pausedDevice = (await a.invoke('devices', { action: 'list' })).paired.find(d => d.deviceId === b.id);
  assert.equal(pausedDevice.paused, true);
  const [box] = draft.option(a.current(), pausedDevice, false).children;
  assert.equal(box.disabled, false, '暂停状态应允许勾选共享对象');
  box.checked = true;
  box.onchange();
  await draft.save(bridge);
  const rows = await a.shares();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].deviceId, b.id);
  assert.equal(rows[0].status, 'pending');
});
