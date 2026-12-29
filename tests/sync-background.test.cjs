/** 合成的三台桌面端，使用真实共享授权、HTTP 回环、数据库 Worker 和前台切库生命周期。 */
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {once}=require('node:events');
const fs=require('node:fs');
const {tmpdir}=require('node:os');
const net=require('node:net');
const {join,resolve}=require('node:path');
const {setTimeout:delay}=require('node:timers/promises');
const {Worker}=require('node:worker_threads');
const {createLibraryEntry,createSharingHost,createSyncService,DatabaseClient,Repository,
  readLibraryRegistry,resolveLibraryPaths,setActiveLibrary,setLibrarySyncEnabled}=require('../dist/storage-test.cjs');

async function until(read, matches, label, timeout=13000) {
  const end=Date.now()+timeout;
  let last;
  do {
    last=await read();
    if (matches(last)) return last;
    await delay(45);
  } while (Date.now()<end);
  assert.fail(label+' '+JSON.stringify(last));
}

async function fixture(t,observe) {
  const root=fs.mkdtempSync(join(tmpdir(),'kn-bg-sync-'));
  const machines=[];
  const binds=new Map();
  const listen=net.Server.prototype.listen;
  t.mock.method(net.Server.prototype,'listen',function (opts,...args) {
    if (opts?.port) {
      binds.set(opts.port,(binds.get(opts.port)??0)+1);
      opts={...opts,host:'127.0.0.1'};
    }
    return listen.call(this,opts,...args);
  });
  t.after(async()=>{
    await Promise.all(machines.map(m=>m.stop()));
    for (const m of machines) {
      assert.equal(m.open.size,0,m.name+' leaked a background Worker');
      assert.deepEqual(m.duplicates,[]);
      assert.ok(m.peak()<=2);
    }
    fs.rmSync(root,{recursive:true,force:true});
  });

  return async function machine(name,secret,title) {
    const stateDir=join(root,name,'state'), dataDir=join(root,name,'data'), parent=join(root,name,'collections');
    fs.mkdirSync(parent,{recursive:true});
    const registry=()=>readLibraryRegistry(stateDir);
    const current=()=>registry().libraries.find(row=>row.id===registry().activeId);
    const baseDir=resolve('dist');
    const probe=net.createServer();
    probe.listen(0,'127.0.0.1'); await once(probe,'listening');
    const port=probe.address().port;
    await new Promise(done=>probe.close(done));
    const open=new Set(), duplicates=[], rounds=[], logs=[];
    let peak=0, picked=0;
    const sharing=createSharingHost({stateDir,dataDir,baseDir,pick:async()=>{
      const dir=join(parent,'accepted-'+(++picked));
      fs.mkdirSync(dir,{recursive:true});
      return dir;
    },isBusy:()=>false});
    const openBackground=sharing.background.open;
    sharing.background.idleMs=320;
    sharing.background.open=entry=>{
      if (entry.id===current().id||open.has(entry.id)) duplicates.push(entry.id);
      const worker=openBackground(entry);
      observe?.(name,worker);
      open.add(entry.id);rounds.push(entry.id);peak=Math.max(peak,open.size);
      const close=worker.close.bind(worker);
      worker.close=async()=>{try{await close()}finally{open.delete(entry.id)}};
      return worker;
    };
    function clientFor(entry) {
      if (open.has(entry.id)) duplicates.push(entry.id);
      const paths=resolveLibraryPaths(dataDir,entry);
      return new DatabaseClient(new Worker(join(baseDir,'worker.cjs'),{workerData:{...paths,contentSync:true}}),
        error=>logs.push(String(error)));
    }
    async function prepare(entry,secret,title) {
      const paths=resolveLibraryPaths(dataDir,entry);
      if (title) {
        const db=new Repository(paths.libraryDir);
        try {
          db.importData([
            {id:'10',kind:'folder',parentId:null,sourceId:null,title:'Deck',content:'',answer:'',position:1,anchor:null},
            {id:'20',kind:'material',parentId:'10',sourceId:null,title,content:'Synthetic',answer:'',position:1,anchor:null},
          ],'fixture');
        } finally {db.close()}
      }
      const c=clientFor(entry);
      try {
        await c.ready;
        await c.request('syncSaveSettings',{config:{enabled:true,startEnabled:true,port,peers:[]},
          secret:{pass:Buffer.from(secret).toString('base64')},name});
        if (title) await c.request('syncContentList',{after:null});
      } finally {await c.close()}
      return entry;
    }
    await prepare(current(),secret,title);
    const handlers=new Map();
    let front;
    const service=createSyncService({
      stateDir,dataDir,sharing,contentSync:true,libraryId:()=>current().id,libraryRoot:()=>current().path,
      isLibrarySyncEnabled:()=>current().syncEnabled!==false,isMainWindow:s=>s==='main',
      isSyncWindow:s=>s==='manager',isEditingElsewhere:()=>false,isDatabaseRunning:()=>!!front?.available,
      getVersion:()=>'test',writeLog:(scope,value)=>logs.push(scope+' '+String(value)),
      waitForDatabase:async()=>front.ready,call:(action,payload)=>front.request(action,payload),
    });
    service.registerIpc({handle:(key,fn)=>handlers.set(key,fn)});
    async function start() {
      front=clientFor(current());await front.ready;await service.loadSettings();
    }
    async function stop() {
      if(!front)return;
      await service.suspend();
      await front.close();front=undefined;
    }
    async function switchTo(entry,during) {
      await service.suspend(entry.id);
      await front.close();
      if(during) await during();
      setActiveLibrary(stateDir,entry.id);
      await start();
    }
    const invoke=async(name,value,sender='manager')=>handlers.get('sync:'+name)({sender},value);
    const status=()=>invoke('status',{light:true});
    const row=async entry=>(await status()).libraries.find(item=>item.libraryId===entry.id);
    const machine={name,open,duplicates,rounds,peak:()=>peak,logs,start,stop,registry,current,invoke,
      switchTo,status,row,service,binds:()=>binds.get(port),
      phase:(entry,phase)=>until(()=>row(entry),r=>r?.phase===phase,name+' '+entry.name+' '+phase),
      manage:(action,entry)=>invoke('manage',{action,libraryId:entry?.id}),
      now:()=>invoke('now',undefined,'main'),
      request:(action,payload)=>front.request(action,payload),
      create:(name,secret,title)=>prepare(createLibraryEntry(stateDir,dataDir,name,parent).created,secret,title),
      async enable(entry,value) {
        setLibrarySyncEnabled(stateDir,entry.id,value);
        await service.refreshLibrarySyncState(entry.id);
      },
      pair:other=>invoke('devices',{action:'add',device:other.device}),
      async grant(entry,other,name) {
        const shares=await invoke('shares',{action:'invite',deviceId:other.device.deviceId,sharedId:entry.sharedId});
        const invite=shares.find(item=>item.sharedId===entry.sharedId&&item.deviceId===other.device.deviceId);
        assert.equal(invite.queued,false);
        await other.invoke('shares',{action:'accept',inviteId:invite.inviteId,name});
        return other.registry().libraries.find(item=>item.sharedId===entry.sharedId);
      },
    };
    machines.push(machine);
    await start();
    machine.device={deviceId:(await status()).deviceId,name,addresses:['127.0.0.1:'+port]};
    return machine;
  };
}

test('不同口令的两库三端各自传卡，前台切换、暂停恢复、断线重试及空闲释放', {timeout:65000},async t=>{
  const make=await fixture(t), x=randomUUID(),y=randomUUID();
  const h=await make('hub',x,'Alpha'),b=await make('left',x),c=await make('right',y);
  const a=h.current(), other=await h.create('Other',y,'Beta'), spare=await h.create('Spare',x);
  await h.enable(spare,false);
  await h.pair(b);await b.pair(h);
  const left=await h.grant(a,b,'Left');
  await b.switchTo(left);
  await h.switchTo(other);
  await h.pair(c);await c.pair(h);
  const right=await h.grant(other,c,'Right');
  await c.switchTo(right);
  await h.manage('rescan',a);
  await h.phase(a,'complete');
  const pulled=await b.now();
  assert.equal(pulled.status.okPeers,1,JSON.stringify(pulled.status.peers));
  assert.equal((await c.now()).status.okPeers,1);
  const title=async peer=>(await peer.request('get',{id:'20'}))?.title;
  assert.equal(await title(b),'Alpha');
  assert.equal(await title(c),'Beta');
  assert.deepEqual(b.registry().libraries.map(r=>r.sharedId).includes(other.sharedId),false);
  assert.deepEqual(c.registry().libraries.map(r=>r.sharedId).includes(a.sharedId),false);
  await h.switchTo(spare,async()=>{
    const remote=await b.now();
    assert.equal(remote.status.okPeers,1,JSON.stringify(remote.status.peers));
  });
  await h.manage('rescan');
  await h.phase(other,'complete');
  assert.equal(h.binds(),1,'切库不应重新绑定端口');
  await until(()=>h.open.size,n=>n===0,'idle');
  const before=h.rounds.length;
  const start=performance.now();
  for(let i=0;i<100;i++) await h.status();
  t.diagnostic('100 lightweight reads: '+(performance.now()-start).toFixed(1)+'ms; peak workers '+h.peak());
  assert.equal(h.rounds.length,before,'status polling opened a Worker');
  assert.equal((await b.now()).status.okPeers,1,'idle library must wake on inbound');
  await h.manage('pause',a);
  assert.equal(h.open.has(a.id),false);
  await h.manage('pause');
  assert.equal((await h.status()).paused,true);
  await h.manage('resume');
  assert.equal((await h.status()).paused,false);
  assert.equal((await h.row(a)).paused,true);
  assert.equal((await h.row(a)).phase,'paused');
  assert.equal((await h.row(spare)).phase,'disabled');
  await h.manage('rescan',other);
  await h.phase(other,'complete');
  assert.equal((await c.now()).status.okPeers,1);
  await b.request('rename',{id:'20',title:'Alpha again'});
  await b.stop();
  await h.manage('resume',a);await h.manage('rescan',a);
  const down=await h.phase(a,'offline');
  assert.ok(down.error);
  await b.start();
  await h.manage('rescan',a);await h.phase(a,'complete');
  await h.switchTo(a);
  assert.equal(await title(h),'Alpha again');
  await h.service.withExclusiveLibrary(other.id,async()=>{
    assert.equal(h.open.has(other.id),false);
    await h.manage('rescan',other);
    assert.equal(h.open.has(other.id),false);
  });
  await h.manage('rescan',other);
  await until(()=>h.open.has(other.id),Boolean,'other library should be scheduled');
  await h.switchTo(other);
  assert.equal(await title(h),'Beta');
  assert.equal(h.open.has(other.id),false);
  await h.stop();
  assert.equal(h.open.size,0);
});
test('五个已授权后台库分批调度，未授权与停用的库不占槽，暂停设备和退出释放 Worker',{timeout:65000},async t=>{
  const make=await fixture(t),secret=randomUUID();
  const h=await make('sender',secret),b=await make('receiver',secret);
  await h.pair(b);await b.pair(h);
  const unshared=await h.create('NotShared',secret);
  const shared=[];
  for(let i=1;i<=5;i++){
    const entry=await h.create('Shared'+i,secret,'Card-'+i);
    await h.grant(entry,b,'Incoming'+i);
    shared.push(entry);
  }
  await h.manage('rescan');await b.manage('rescan');
  await until(()=>[new Set(h.rounds).size,new Set(b.rounds).size],counts=>counts.every(n=>n===5),'all jobs admitted');
  assert.equal(h.rounds.includes(unshared.id),false);
  // 两端同时调度时，所有库最终都要完成一个回合，不允许只证明开过库。
  const finished=async m=>(await m.status()).libraries.filter(r=>shared.some(e=>e.sharedId===r.sharedId));
  await until(async()=>{
    const rows=await Promise.all([finished(h),finished(b)]);
    for(const [index,m] of [h,b].entries()) {
      const retry=rows[index].find(row=>row.phase==='offline'||row.phase==='failed');
      if(retry) await m.manage('rescan',{id:retry.libraryId});
    }
    return rows.map(list=>list.map(row=>row.phase));
  },rows=>rows.every(list=>list.length===5&&list.every(phase=>phase==='complete')),'five-library convergence',22000);
  await until(()=>[h.open.size,b.open.size],sizes=>sizes.every(n=>n===0),'workers did not settle',9000);
  assert.ok(h.peak()<=2 && b.peak()<=2);
  t.diagnostic('5 libraries, maximum background Workers: '+h.peak()+'/'+b.peak());
  await h.enable(shared[0],false);
  assert.equal((await h.row(shared[0])).phase,'disabled');
  assert.equal(h.open.has(shared[0].id),false);
  await h.invoke('devices',{action:'pause',deviceId:b.device.deviceId});
  await until(()=>h.open.size,n=>n===0,'paused device');
  const paused=h.rounds.length;
  await h.manage('rescan');
  await delay(600);
  assert.equal(h.rounds.length,paused);
  await h.invoke('devices',{action:'resume',deviceId:b.device.deviceId});
  await h.manage('rescan',shared[2]);
  await until(()=>h.rounds.slice(paused),rows=>rows.includes(shared[2].id),'resume');
  assert.equal(h.rounds.slice(paused).includes(shared[0].id),false);
  await h.stop();
  assert.equal(h.open.size,0);
});

test('后台库暂不可用时单独报错，重新扫描恢复，不新建缺失的库文件',{timeout:35000},async t=>{
  const make=await fixture(t),secret=randomUUID();
  const h=await make('host',secret),b=await make('peer',secret);
  await h.pair(b);await b.pair(h);
  const entry=await h.create('Existing',secret,'Return');
  const db=join(entry.path,'library','library.sqlite');
  const alternate=db+'.offline';
  fs.renameSync(db,alternate);
  const replica=await h.grant(entry,b,'Replica');
  await b.switchTo(replica);
  await h.manage('rescan',entry);
  assert.ok((await h.phase(entry,'failed')).error);
  assert.equal(fs.existsSync(db),false);
  assert.equal(h.open.size,0);
  fs.renameSync(alternate,db);
  await h.manage('rescan',entry);
  await h.phase(entry,'complete');
  const result=await b.now();
  assert.equal(result.status.okPeers,1,JSON.stringify(result.status.peers));
  assert.equal((await b.request('get',{id:'20'})).title,'Return');
});


test('后台清除状态随入站更新，读失败保持未知，重扫恢复完整计数',{timeout:50000},async t=>{
  const zero={clearPending:0,clearDisputes:0,clearRatings:0};
  let counts=zero,reads=0;
  const make=await fixture(t,(name,worker)=>{
    if(name!=='hub')return;
    const request=worker.request.bind(worker);
    worker.request=async(action,payload)=>{
      const value=await request(action,payload);
      if(action!=='syncPendingCounts')return value;
      reads++;
      if(!counts)throw Error('pending counts unavailable');
      return {...value,...counts};
    };
  });
  const secret=randomUUID(),h=await make('hub',secret,'Alpha'),b=await make('left',secret);
  const a=h.current(),spare=await h.create('Spare',secret);
  await h.pair(b);await b.pair(h);
  await b.switchTo(await h.grant(a,b,'Left'));
  const idle=()=>until(()=>h.open.size,n=>n===0,'idle');
  const scan=async()=>{
    const start=reads;
    await h.manage('rescan',a);
    await until(()=>reads,v=>v>start,'read');
    await h.phase(a,'complete');await idle();
    return structuredClone(await h.row(a));
  };
  await h.switchTo(spare);
  assert.equal((await scan()).clearPending,0);
  counts={clearPending:4,clearDisputes:5,clearRatings:6};
  const start=reads;
  assert.equal((await b.now()).status.okPeers,1);
  await until(()=>reads,v=>v>start,'inbound');
  await idle();
  const incoming=await h.row(a);
  for(const key of Object.keys(counts))assert.equal(incoming[key],counts[key]);
  for(const bad of [null,{...zero,clearPending:undefined}]){
    counts=bad;
    const failed=await scan();
    assert.equal(failed.clearCountsUnknown,true);
    for(const key of Object.keys(zero))assert.equal(failed[key],undefined);
  }
  counts=zero;
  const restored=await scan();
  assert.equal(restored.clearCountsUnknown,false);
  for(const key of Object.keys(zero))assert.equal(restored[key],0);
});

test('整库导出等已受理的前台和后台入站写入结束，暂停后拒绝新请求',{timeout:45000},async t=>{
  const {syncPeerPost}=require('../dist/storage-test.cjs');
  const make=await fixture(t),secret=randomUUID();
  const h=await make('hub',secret,'Alpha'),b=await make('peer',secret);
  const target=h.current(),spare=await h.create('Spare',secret,'Other');
  await h.pair(b);await b.pair(h);
  const dest=await h.grant(target,b,'Received');
  await b.switchTo(dest);
  const inv=(await h.invoke('shares',{action:'list'})).find(s=>s.sharedId===target.sharedId);
  const share={deviceId:b.device.deviceId,targetId:h.device.deviceId,sharedId:target.sharedId,inviteId:inv.inviteId};
  const send=syncPeerPost(h.device.addresses[0],secret);
  const list=await h.request('syncContentList',{since:0});
  const data={deviceId:b.device.deviceId,indexId:list.indexId,seq:list.lastSeq};
  const post=()=>send('/sync/content/ack',{share,data});
  await b.stop();
  const request=DatabaseClient.prototype.request;
  let gate;
  t.mock.method(DatabaseClient.prototype,'request',async function(action,input,...rest){
    if(action!=='syncContentAcknowledge'||input?.deviceId!==data.deviceId||!gate)
      return request.call(this,action,input,...rest);
    const g=gate;
    const result=await request.call(this,action,input,...rest);
    g.accepted=result;
    g.enter.resolve();
    await g.release.promise;
    g.done=true;
    return result;
  });
  for(const background of [false,true]){
    if(background){
      await h.switchTo(spare);
      await h.manage('resume',target);
      await until(()=>h.row(target),row=>row?.phase==='offline'||row?.phase==='failed','background ready');
    }
    gate={enter:Promise.withResolvers(),release:Promise.withResolvers(),done:false};
    const pending=post().catch(e=>e);
    let began=false,finished=false;
    try{
      await Promise.race([gate.enter.promise,pending.then(x=>assert.fail('未调度写入 '+String(x)))]);
      assert.equal(gate.accepted,true);
      // 等待中的确认只属于目标库，另一座库的备份无需等待。
      if(!background)await h.service.withPausedLibrary(spare.id,async()=>assert.equal(gate.done,false));
      const exporting=h.service.withPausedLibrary(target.id,async()=>{began=true;finished=gate.done});
      await h.phase(target,'paused');
      await assert.rejects(post(),{status:403});
      await delay(80);
      const early=began;
      gate.release.resolve();
      const [reply]=await Promise.all([pending,exporting]);
      assert.ok(reply instanceof Error);
      assert.equal(early,false,background?'后台提前导出':'前台提前导出');
      assert.equal(finished,true);
      assert.equal((await h.row(target)).phase,'paused');
    }finally{gate.release.resolve()}
  }
});
