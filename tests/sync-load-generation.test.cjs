/** 用真实同步服务、受控数据库回执和虚拟时钟验证重载、切库与退出；禁止网络与发现。 */
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {mkdtempSync,rmSync}=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {createSyncService}=require('../dist/storage-test.cjs');

const day=86_400_000;
const empty={daily:0,automatic:0,delayed:0,grants:0};
const running={daily:1,automatic:1,delayed:1,grants:1};
function clock(t) {
  const timers=new Set();
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  for(const [create,cancel,repeat] of [['setTimeout','clearTimeout',false],['setInterval','clearInterval',true]]){
    t.mock.method(globalThis,create,(fn,ms,...args)=>{
      const timer={run:()=>fn(...args),ms,due:now+ms,repeat,unref(){return this}};
      timers.add(timer);
      return timer;
    });
    t.mock.method(globalThis,cancel,key=>timers.delete(key));
  }
  return {
    dailyTimer:()=>[...timers].find(item=>item.repeat&&item.ms===day),
    count:()=>({
      daily:[...timers].filter(item=>item.repeat&&item.ms===day).length,
      automatic:[...timers].filter(item=>!item.repeat&&item.ms>=45000&&item.ms<75000).length,
      delayed:[...timers].filter(item=>!item.repeat&&item.ms===1000).length,
      grants:[...timers].filter(item=>item.repeat&&item.ms===30000).length,
    }),
    async advanceDay(){
      const end=now+day;
      let steps=0;
      for(;;){
        const next=[...timers].filter(item=>item.due<=end).sort((a,b)=>a.due-b.due)[0];
        if(!next)break;
        assert.ok(++steps<15000,'定时器不得无限自增');
        now=next.due;
        if(next.repeat) next.due+=next.ms;
        else timers.delete(next);
        next.run();
        await Promise.resolve();
      }
      now=end;
      await new Promise(setImmediate);
    },
  };
}

function fixture(t){
  const network=[];
  const root=mkdtempSync(join(tmpdir(),'kn-sync-generation-'));
  for(const [target,method] of [
    [globalThis,'fetch'],[require('node:net').Server.prototype,'listen'],
    [require('node:net').Socket.prototype,'connect'],[require('node:dgram'),'createSocket'],
    [require('node:dns'),'lookup'],[require('node:dns').promises,'lookup'],
    [require('node:http'),'request'],[require('node:https'),'request'],
  ])t.mock.method(target,method,()=>{network.push(method);throw Error('禁止任何网络调用')});
  t.mock.method(require('node:os'),'networkInterfaces',()=>({}));
  const timers=clock(t);
  const entries=['alpha','beta'].map(id=>({id,sharedId:randomUUID(),name:id,createdAt:new Date().toISOString()}));
  const gates=[],calls=[],reads=[],logs=[],handlers=new Map();
  let activeId='alpha',revision=0,failure;
  function checkFailure(point){
    if(failure!==point)return;
    failure=undefined;
    throw Error('synthetic failure: '+point);
  }
  const service=createSyncService({
    stateDir:root,dataDir:root,libraryId:()=>activeId,
    sharing:{registry:()=>{checkFailure('attach');return {schemaVersion:2,activeId,libraries:entries}},
      background:{open(){throw Error('未共享的库不应打开后台 Worker')}}},
    isLibrarySyncEnabled:()=>true,isDatabaseRunning:()=>true,waitForDatabase:async()=>{},
    getVersion:()=>'isolated',isMainWindow:()=>true,isSyncWindow:()=>true,
    isEditingElsewhere:()=>false,writeLog:scope=>logs.push(scope),
    call:async(action,payload)=>{
      const key=action==='settingGet'?payload.key:action;
      checkFailure(key);
      if(key==='syncSettings')revision++;
      const version=revision;
      if(gates[0]?.key===key){
        const gate=gates.shift();
        gate.entered.resolve();
        await gate.release.promise;
      }
      if(key==='syncSettings')return {startEnabled:false,peers:[]};
      if(key==='syncDeviceName')return 'synthetic-'+version;
      if(action==='settingGet')return null;
      if(action==='syncSettingsConflicts')return [];
      if(action==='syncConflictRecords'){
        reads.push(activeId);
        return [];
      }
      if(action==='syncConflictResolutions'){
        assert.deepEqual(payload.items,[]);
        return {};
      }
      if(action==='syncPendingCounts')return {dirty:version,staged:version,pending:version};
      calls.push([action,activeId]);
      return {versions:0};
    },
  });
  service.registerIpc({handle:(key,fn)=>handlers.set(key,fn)});
  t.after(async()=>{
    try{await service.suspend()}
    finally{rmSync(root,{recursive:true,force:true})}
    assert.deepEqual(network,[]);
  });
  return {
    ...timers,calls,reads,logs,
    failNext:point=>{failure=point},
    status:()=>handlers.get('sync:status')({sender:{}},{light:true}),
    manage:(action,libraryId)=>handlers.get('sync:manage')({sender:{}},{action,libraryId}),
    load:()=>service.loadSettings(),
    suspend:next=>service.suspend(next),
    async switchTo(next){await service.suspend(next);activeId=next;await service.loadSettings()},
    async hold(key='syncPendingCounts'){
      const gate={key,entered:Promise.withResolvers(),release:Promise.withResolvers()};
      gates.push(gate);
      const result=service.loadSettings();
      await gate.entered.promise;
      return async()=>{gate.release.resolve();await result};
    },
  };
}

test('连续双加载和四次 A/B 切换始终只有一个当前库定时器', async t=>{
  const f=fixture(t);
  await f.load();
  for(const next of ['beta','alpha','beta','alpha']){
    await f.load();
    assert.deepEqual(f.count(),running);
    await f.switchTo(next);
    assert.deepEqual(f.count(),running);
  }
  f.calls.length=0;
  await f.advanceDay();
  assert.deepEqual(f.calls,[['syncContentGc','alpha']]);
  await f.suspend();
  assert.deepEqual(f.count(),empty);
});

for(const [order,key] of [['先发先回','syncPendingCounts'],['后发先回','syncPendingCounts'],['后发先回','syncDeviceName']]){
  test('重叠加载 '+key+' '+order+'：只发布最新设置、计数和回收任务',async t=>{
    const f=fixture(t);
    const first=await f.hold(key),second=await f.hold(key);
    if(order==='先发先回'){
      await first();
      assert.equal(f.count().daily,0);
      await second();
    }else{
      await second();
      assert.deepEqual(f.count(),running);
      await first();
    }
    assert.deepEqual(f.count(),running);
    const status=await f.status();
    assert.equal(status.deviceName,'synthetic-2');
    assert.equal(status.status.dirtyContent,2);
    assert.deepEqual(f.reads,key==='syncPendingCounts'?['alpha','alpha']:['alpha']);
    assert.deepEqual(f.calls,[['syncContentGc','alpha']]);
    await f.advanceDay();
    assert.deepEqual(f.calls,[['syncContentGc','alpha'],['syncContentGc','alpha']]);
    await f.suspend();
    assert.deepEqual(f.count(),empty);
  });
}

for(const next of ['beta','alpha','shutdown']){
  test('挂起后迟到的统计回执不能重新安装旧周期：'+next,async t=>{
    const f=fixture(t);
    const late=await f.hold();
    if(next==='shutdown'){
      await f.suspend();
      assert.deepEqual(f.count(),empty);
    }else{
      await f.switchTo('beta');
      if(next==='alpha')await f.switchTo('alpha');
    }
    const expected=next==='shutdown'?empty:running;
    assert.deepEqual(f.count(),expected);
    f.calls.length=0;
    await late();
    assert.deepEqual(f.count(),expected);
    assert.deepEqual(f.calls,[]);
    await f.advanceDay();
    assert.deepEqual(f.calls,next==='shutdown'?[]:[['syncContentGc',next]]);
    assert.equal(f.logs.includes('sync:content-gc'),false);
    await f.suspend();
    assert.deepEqual(f.count(),empty);
  });
}

test('管理窗口暂停与恢复不重复装载，单库暂停穿过前台切换',async t=>{
  const f=fixture(t);
  await f.load();
  await f.manage('pause','beta');
  await f.manage('pause');
  const paused=await f.status();
  assert.equal(paused.paused,true);
  assert.equal(paused.libraries.find(row=>row.libraryId==='beta').paused,true);
  await f.manage('resume');
  const resumed=await f.status();
  assert.equal(resumed.paused,false);
  assert.equal(resumed.libraries.find(row=>row.libraryId==='alpha').paused,false);
  assert.equal(resumed.libraries.find(row=>row.libraryId==='beta').paused,true);
  await f.switchTo('beta');
  const current=await f.status();
  assert.equal(current.libraries.find(row=>row.libraryId==='beta').paused,true);
  assert.equal(current.config.enabled,false);
  await f.manage('resume','beta');
  await f.manage('rescan','beta');
  assert.equal((await f.status()).libraries.find(row=>row.libraryId==='beta').paused,false);
  assert.deepEqual(f.calls,[['syncContentGc','alpha'],['syncContentGc','beta']]);
  assert.deepEqual(f.count(),running);
  await f.suspend();
  assert.deepEqual(f.count(),empty);
});

for(const failure of ['attach','syncSettings']){
  test('同会话重载失败不撤销已安装的日回收，重试只替换一次：'+failure,async t=>{
    const f=fixture(t);
    await f.load();
    const installed=f.dailyTimer();
    f.calls.length=0;
    f.failNext(failure);
    await assert.rejects(f.load(),new RegExp('synthetic failure: '+failure));
    assert.deepEqual(f.count(),running);
    assert.equal(f.dailyTimer(),installed);
    assert.deepEqual(f.calls,[]);
    await f.advanceDay();
    assert.deepEqual(f.calls,[['syncContentGc','alpha']]);
    f.calls.length=0;
    await f.load();
    assert.deepEqual(f.count(),running);
    assert.notEqual(f.dailyTimer(),installed);
    installed.run(); // 已入队的旧回调即使被调用也不能触发回收。
    assert.deepEqual(f.calls,[['syncContentGc','alpha']]);
    await f.advanceDay();
    assert.deepEqual(f.calls,[['syncContentGc','alpha'],['syncContentGc','alpha']]);
    const replacement=f.dailyTimer();
    await f.suspend();
    replacement.run();
    await new Promise(setImmediate);
    assert.deepEqual(f.count(),empty);
    assert.equal(f.logs.includes('sync:content-gc'),false);
  });
}

test('重载跨过整日且更新的尝试失败，旧成功回执也不能抢走已安装周期',async t=>{
  const f=fixture(t);
  await f.load();
  const installed=f.dailyTimer();
  f.calls.length=0;
  const late=await f.hold('syncDeviceName');
  await f.advanceDay();
  assert.deepEqual(f.calls,[['syncContentGc','alpha']]);
  f.failNext('attach');
  await assert.rejects(f.load(),/synthetic failure: attach/);
  await late();
  assert.equal(f.dailyTimer(),installed);
  assert.equal((await f.status()).deviceName,'synthetic-1');
  assert.deepEqual(f.calls,[['syncContentGc','alpha']]);
  await f.advanceDay();
  assert.deepEqual(f.calls,[['syncContentGc','alpha'],['syncContentGc','alpha']]);
  await f.suspend();
  assert.deepEqual(f.count(),empty);
});

for(const next of ['shutdown','beta','rollback']){
  test('已有周期且再次加载未完成，挂起立即撤销旧周期、迟到回执无效：'+next,async t=>{
    const f=fixture(t);
    await f.load();
    const installed=f.dailyTimer();
    const late=await f.hold();
    assert.equal(f.dailyTimer(),installed);
    f.calls.length=0;
    if(next==='shutdown'){
      const stopping=f.suspend();
      assert.deepEqual(f.count(),empty);
      await stopping;
    }else if(next==='rollback'){
      f.failNext('syncSettings');
      await assert.rejects(f.switchTo('beta'),/synthetic failure: syncSettings/);
      assert.equal(f.count().daily,0);
      assert.equal(f.count().automatic,0);
      assert.deepEqual(f.calls,[]);
      await f.switchTo('alpha');
    }else await f.switchTo('beta');
    const current=next==='shutdown'?[]:[['syncContentGc',next==='rollback'?'alpha':'beta']];
    installed.run();
    await late();
    assert.deepEqual(f.count(),next==='shutdown'?empty:running);
    assert.deepEqual(f.calls,current);
    await f.advanceDay();
    assert.deepEqual(f.calls,[...current,...current]);
    assert.equal(f.logs.includes('sync:content-gc'),false);
    await f.suspend();
    assert.deepEqual(f.count(),empty);
  });
}

test('桌面同步按本次打开逐库恢复，重载、切库和备份不会擅自启动',async t=>{
  const root=mkdtempSync(join(tmpdir(),'kn-sync-open-')),handlers=new Map(),listens=[];
  const entry=id=>({id,name:id,sharedId:randomUUID(),createdAt:new Date().toISOString()});
  const libraries=[entry('alpha'),entry('beta')];
  let activeId='alpha';
  t.mock.method(require('node:net').Server.prototype,'listen',function(options){
    listens.push(options.host);
    this.emit('listening');
    return this;
  });
  const service=createSyncService({
    stateDir:root,dataDir:root,pauseOnOpen:true,libraryId:()=>activeId,
    sharing:{registry:()=>({schemaVersion:2,activeId,libraries}),
      background:{open(){throw Error('未共享的库不应打开后台 Worker')}}},
    isLibrarySyncEnabled:()=>true,isDatabaseRunning:()=>true,waitForDatabase:async()=>{},
    getVersion:()=>'isolated',isMainWindow:()=>true,isSyncWindow:()=>true,isEditingElsewhere:()=>false,
    writeLog:()=>{},call:async(action,payload)=>{
      if(action==='settingGet')return payload.key==='syncSettings'?{startEnabled:activeId==='alpha',peers:[]}:null;
      if(action==='syncSettingsConflicts'||action==='syncConflictRecords')return [];
      return {};
    }
  });
  t.after(async()=>{try{await service.suspend()}finally{rmSync(root,{recursive:true,force:true})}});
  service.registerIpc({handle:(name,fn)=>handlers.set(name,fn)});
  const invoke=(name,arg)=>handlers.get('sync:'+name)({sender:{}},arg);
  const status=()=>invoke('status',{light:true});
  const manage=(action,libraryId)=>invoke('manage',{action,libraryId});
  const check=async enabled=>{
    const current=await status();
    assert.equal(current.librarySyncEnabled,enabled);
    assert.equal(current.config.enabled,enabled);
    assert.equal((await invoke('configuration')).config.enabled,enabled);
    assert.equal(current.libraries.find(row=>row.libraryId===activeId).paused,!enabled);
  };
  await service.loadSettings();
  await check(false);
  libraries.push(entry('added'));
  await service.refreshLibrarySyncState('added');
  assert.equal((await status()).libraries.find(row=>row.libraryId==='added').paused,true);
  await service.loadSettings();
  await invoke('now');
  await check(false);
  assert.equal(listens.length,0);
  await manage('resume',activeId);
  await check(true);
  assert.ok(listens.length>0);
  await service.withPausedLibrary(activeId,async()=>{
    await check(false);
    await assert.rejects(manage('resume',activeId),/正在备份/);
  });
  await check(false);
  await manage('resume',activeId);
  await assert.rejects(service.withPausedLibrary(activeId,async()=>{throw Error('export failed')}),/export failed/);
  await service.loadSettings();
  await check(false);
  await service.suspend('beta');activeId='beta';await service.loadSettings();
  await check(false);
  await manage('resume','beta');
  await check(true);
  await service.loadSettings();
  await check(true);
  await service.suspend('alpha');activeId='alpha';await service.loadSettings();
  await check(false);
  assert.equal((await status()).libraries.find(row=>row.libraryId==='beta').paused,false);
  await service.suspend('beta');activeId='beta';await service.loadSettings();
  await check(false);
});
