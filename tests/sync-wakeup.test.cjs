const assert=require('node:assert/strict');
const {test}=require('node:test');
const {mkdtempSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {createServer}=require('node:net');
const {backoffDelay,createSyncService,createSyncHttpServer,createSyncRequestVerifier,syncPeerPost}=require('../dist/storage-test.cjs');

function getFreePort(){
  return new Promise((resolve,reject)=>{
    const srv=createServer();
    srv.once('error',reject);
    srv.listen(0,'127.0.0.1',()=>{
      const port=srv.address().port;
      srv.close(()=>resolve(port));
    });
  });
}

function makeIpc(){
  const handlers=new Map();
  return {
    handle:(name,fn)=>handlers.set(name,fn),
    invoke:(name,...args)=>handlers.get(name)({sender:{}},...args),
  };
}

function makeStubCall(settings){
  return async(action,payload)=>{
    if(action==='settingGet'){
      if(payload.key==='syncSettings')return settings.config;
      if(payload.key==='syncSecret')return {pass:Buffer.from(settings.passphrase,'utf8').toString('base64')};
      if(payload.key==='syncDeviceName')return settings.deviceName;
      return null;
    }
    if(action==='syncSaveSettings')return true;
    if(action==='syncPendingCounts')return {dirty:0,staged:0,pending:0};
    if(action==='syncSettingsConflicts')return [];
    if(action==='syncConflictRecords')return [];
    if(action==='syncLegacyDecisions')return [];
    if(action==='syncReplayPending')return {applied:0,conflicts:[]};
    if(action==='syncIdsAll')return payload?.digestOnly?'empty-digest':{ids:[]};
    if(action==='syncDecisions')return [];
    if(action==='syncSettingsExport')return [];
    if(action==='syncSettingsReceive')return {applied:[],conflicts:[]};
    if(action==='syncSettingsResolve')return {key:payload?.key||'k',value:1};
    if(action==='syncContentGc')return {nodes:0,versions:0,skipped:''};
    return {};
  };
}

test('退避阶梯：backoffDelay 四档为 15s / 60s / 3m / 10m',()=>{
  assert.equal(backoffDelay(0,0.5),0);
  assert.equal(backoffDelay(1,0.5),15_000);
  assert.equal(backoffDelay(2,0.5),60_000);
  assert.equal(backoffDelay(3,0.5),3*60_000);
  assert.equal(backoffDelay(4,0.5),10*60_000);
  assert.equal(backoffDelay(9,0.5),10*60_000);
});

test('双向唤醒与防乒乓：B 端多地址退避红灯后，A 端 ping 唤醒 B 端自动变绿且不再无限互 ping',async()=>{
  const dirB=mkdtempSync(join(tmpdir(),'kasaneri-wakeup-b-'));
  const dirA=mkdtempSync(join(tmpdir(),'kasaneri-wakeup-a-'));
  const portB=await getFreePort();
  const portA=await getFreePort();
  const deadPort=await getFreePort();
  const pass='wakeup-secret';
  const ipcB=makeIpc();
  const serviceB=createSyncService({
    contentSync:false,
    call:makeStubCall({
      config:{startEnabled:true,port:portB,peers:[
        {name:'A',address:`127.0.0.1:${portA}`},
        {name:'A',address:`127.0.0.1:${deadPort}`},
      ]},
      passphrase:pass,
      deviceName:'B',
    }),
    waitForDatabase:async()=>{},
    isDatabaseRunning:()=>true,
    isMainWindow:()=>true,
    isEditingElsewhere:()=>false,
    dataDir:dirB,
    stateDir:dirB,
    getVersion:()=>'1.305.192',
    writeLog:()=>{},
  });
  serviceB.registerIpc(ipcB);

  let pingCountOnA=0;
  let notifyCountOnA=0;
  const verifyA=createSyncRequestVerifier(join(dirA,'req.sqlite'));
  const serverA=createSyncHttpServer({
    contentSync:false,
    passphrase:()=>pass,
    verify:verifyA,
    waitForDatabase:async()=>{},
    call:makeStubCall({config:{},passphrase:pass,deviceName:'A'}),
    getVersion:()=>'1.305.192',
    deviceId:'dev-A',
    promoteLegacyDecisions:async()=>{},
    writeConflicts:async()=>{},
    peerSeen:(info)=>{
      if(info.nudge)notifyCountOnA+=1;
      else pingCountOnA+=1;
    },
    onError:()=>{},
  });

  try{
    await serviceB.loadSettings();
    // 1. A 尚未上线，B 主动 sync:now 失败进入多地址退避（红灯）
    const failed=await ipcB.invoke('sync:now');
    assert.equal(failed.status.connected,false);
    assert.equal(failed.status.failedPeers,1);

    // 2. 启动 A 并从 A 向 B 发起 /sync/ping
    await new Promise(resolve=>serverA.listen(portA,'127.0.0.1',resolve));
    const postToB=syncPeerPost(`127.0.0.1:${portB}`,pass);
    await postToB('/sync/ping',{deviceId:'dev-A',name:'A',port:portA});

    // 3. B 应在 2.5 秒内自动清退避并反向完成同步变绿
    const deadline=Date.now()+3000;
    let statusB=await ipcB.invoke('sync:status',{light:true});
    while((!statusB.status.connected||statusB.status.running||statusB.status.failedPeers>0)&&Date.now()<deadline){
      await new Promise(r=>setTimeout(r,100));
      statusB=await ipcB.invoke('sync:status',{light:true});
    }
    assert.equal(statusB.status.connected,true);
    assert.equal(statusB.status.failedPeers,0);
    const pingsAfterWakeup=pingCountOnA;
    assert.ok(pingsAfterWakeup>=1);

    // 4. 防乒乓：B 已全绿连接时，A 再发常规 /sync/ping，B 不应反向再发起新一轮 ping
    await postToB('/sync/ping',{deviceId:'dev-A',name:'A',port:portA});
    await new Promise(r=>setTimeout(r,1300));
    assert.equal(pingCountOnA,pingsAfterWakeup,'已全绿时常规 ping 不得触发反向同步');

    // 5. 冲突裁决完成后自动向对端发出 /sync/notify
    await ipcB.invoke('sync:resolve-settings-conflict','theme','local');
    const nudgeDeadline=Date.now()+3000;
    while(notifyCountOnA<1&&Date.now()<nudgeDeadline){
      await new Promise(r=>setTimeout(r,100));
    }
    assert.ok(notifyCountOnA>=1,'冲突裁决后应自动向对端发送 /sync/notify');

    // 6. 手动点「立即同步」(sync:now) 后也会主动发 /sync/notify 催对端来拉本机改动
    const notifyBeforeNow=notifyCountOnA;
    await ipcB.invoke('sync:now');
    assert.ok(notifyCountOnA>notifyBeforeNow,'sync:now 应主动向对端发送 /sync/notify');
  }finally{
    serviceB.stopDiscovery();
    await ipcB.invoke('sync:configure',{enabled:false}).catch(()=>{});
    await new Promise(resolve=>serverA.close(resolve));
    verifyA.close?.();
    try{rmSync(dirB,{recursive:true,force:true});}catch{}
    try{rmSync(dirA,{recursive:true,force:true});}catch{}
  }
});
