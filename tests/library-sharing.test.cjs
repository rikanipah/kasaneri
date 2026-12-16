/** 本机回环双端：真实共享控制、目录选择、空库 Worker 与前台会话路由。 */
const assert=require('node:assert/strict');
const {test}=require('node:test');
const {randomUUID}=require('node:crypto');
const fs=require('node:fs'),os=require('node:os'),net=require('node:net');
const {join,resolve}=require('node:path');
const {once}=require('node:events');
const {Worker}=require('node:worker_threads');
const {DatabaseClient,createSyncService,createSharingHost,readLibraryRegistry,setActiveLibrary,createLibraryEntry,Repository,syncPeerPost}=require('../dist/storage-test.cjs');

async function setup(t){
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
   client=new DatabaseClient(new Worker(resolve('dist/worker.cjs'),{workerData:{libraryDir:path,contentSync:true}}),()=>{});
   clients.push(client);await client.ready;return client;
  }
  const call=async(action,payload)=>{
   if(action==='settingGet'){
    if(payload.key==='syncSettings')return {startEnabled:true,port,peers:[]};
    if(payload.key==='syncSecret')return {pass:Buffer.from(secret).toString('base64')};
    return null;
   }
   if(client)return client.request(action,payload);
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
   service=createSyncService({stateDir,dataDir,sharing,call,contentSync:true,libraryId:()=>current().id,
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
  return {name,id,stateDir,dataDir,parent,connect,address,counts,device,invoke,shares,registry,current,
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
 await assert.rejects(accept('total'));
 const existing=join(b.parent,'AlreadyHere');fs.mkdirSync(existing);fs.writeFileSync(join(existing,'note'),'keep');
 await assert.rejects(accept('AlreadyHere'));
 assert.equal(fs.readFileSync(join(existing,'note'),'utf8'),'keep');
 assert.equal((await b.shares())[0].status,'pending');
 await accept('Study');
 const incoming=b.registry().libraries.find(r=>r.name==='Study');
 assert.equal(incoming.sharedId,inv.sharedId);
 assert.equal(incoming.path,join(b.parent,'Study'));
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
 await a.shares('revoke',{inviteId:inv.inviteId});
 await left.request('rename',{id:'20',title:'Private'});
 await b.invoke('now',undefined,'main');
 assert.equal((await right.request('get',{id:'20'})).title,'Shared');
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
