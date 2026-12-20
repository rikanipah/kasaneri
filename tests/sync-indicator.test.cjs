const assert=require('node:assert/strict');
const {test}=require('node:test');
const {mkdtempSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {syncIndicatorState,hasPeerBuildMismatch,createSyncHttpServer,createSyncRequestVerifier,syncPeerPost}=require('../dist/storage-test.cjs');

const now=1_800_000_000_000;
const peers=[{name:'Test-PC',address:'100.64.0.83:38641'}];
const snapshot=(status,config={enabled:true,peers},extra={})=>({status,config,...extra});

test('同步圆点：绿＝全部完成、黄＝正在同步/有冲突/未完全同步、红＝未连接/失败、灰＝停用',()=>{
  // 停用 / 没有对端 → 灰
  assert.equal(syncIndicatorState(snapshot({lastOk:now-1000},{enabled:false,peers}),now).state,'off');
  assert.equal(syncIndicatorState(snapshot({lastOk:now-1000},{enabled:true,peers:[]}),now).state,'off');
  // 正在同步 / 有待推本地改动 → 黄
  assert.equal(syncIndicatorState(snapshot({running:true,error:'Test-PC：超时',lastOk:now-1000,okPeers:0}),now).state,'running');
  assert.equal(syncIndicatorState(snapshot({pendingPush:true,lastOk:now-1000,lastCheck:now-2000,okPeers:1}),now).state,'running');
  // 已连接且全部干净 → 绿
  assert.equal(syncIndicatorState(snapshot({lastOk:now-1000,lastCheck:now-2000,okPeers:1,failedPeers:0}),now).state,'ok');
  assert.equal(syncIndicatorState(snapshot({lastOk:now-11*60*1000,lastCheck:now-2000,okPeers:1}),now).state,'ok');
  // 有冲突（排程 / 内容 / 设置 / 结构）→ 黄
  assert.equal(syncIndicatorState(snapshot({lastOk:now-1000,lastCheck:now-2000,okPeers:1,conflicts:1}),now).state,'warning');
  assert.equal(syncIndicatorState(snapshot({lastOk:now-1000,lastCheck:now-2000,okPeers:1,contentConflicts:2}),now).state,'warning');
  assert.equal(syncIndicatorState(snapshot({lastOk:now-1000,lastCheck:now-2000,okPeers:1,settingsConflicts:1}),now).state,'warning');
  assert.equal(syncIndicatorState(snapshot({lastOk:now-1000,lastCheck:now-2000,okPeers:1,pendingItems:[{nodeId:'a',reason:'children',title:'A',ids:['b']}]}),now).state,'warning');
  // 待写回 → 黄
  const waiting=syncIndicatorState(snapshot({lastOk:now-1000,lastCheck:now-2000,okPeers:1,pendingItems:[{nodeId:'a',reason:'parent',title:'A',ids:['b']}]}),now);
  assert.equal(waiting.state,'warning');
  assert.match(waiting.title,/1/);
  // 部分对端未连上 → 黄（未完全同步）
  const partial=syncIndicatorState(snapshot({lastOk:now-1000,lastCheck:now-2000,okPeers:1,failedPeers:1,error:'Test-PC (局域网备用)：fetch failed'}),now);
  assert.equal(partial.state,'warning');
  assert.match(partial.title,/1/);
  // 两端版本不一致 → 黄
  assert.equal(syncIndicatorState(snapshot({lastOk:now-1000,lastCheck:now-2000,okPeers:1,version:'0.9.0',peerVersions:{'100.64.0.83:38641':'0.8.1'}}),now).state,'warning');
  // 同步循环停了（很久没检查）→ 红
  assert.equal(syncIndicatorState(snapshot({lastOk:now-11*60*1000,lastCheck:now-11*60*1000,okPeers:1}),now).state,'error');
  // 全部失败 / 未连接 → 红
  assert.equal(syncIndicatorState(snapshot({lastOk:now-1000,lastCheck:now-2000,okPeers:0,failedPeers:1,error:'Test-PC：连接超时'}),now).state,'error');
  assert.equal(syncIndicatorState(snapshot({lastOk:0,okPeers:0}),now).state,'error');
});

test('同步圆点：本机还有未送出的改动或待写回时不能是绿',()=>{
  const clean={lastOk:now-1000,lastCheck:now-2000,okPeers:1,failedPeers:0};
  assert.equal(syncIndicatorState(snapshot({...clean,dirtyContent:0,stagedOps:0,contentPending:0}),now).state,'ok');
  const dirty=syncIndicatorState(snapshot({...clean,dirtyContent:3}),now);
  assert.equal(dirty.state,'warning');
  assert.match(dirty.title,/3/);
  assert.equal(syncIndicatorState(snapshot({...clean,stagedOps:2}),now).state,'warning');
  // 待写回以资料库里的实际条数为准：列表过期了也不会假绿。
  assert.equal(syncIndicatorState(snapshot({...clean,contentPending:2}),now).state,'warning');
  // 结构类待写回已经算进冲突数，不再重复计一次。
  const structure=syncIndicatorState(snapshot({...clean,contentPending:1,
    pendingItems:[{nodeId:'a',reason:'children',title:'A',ids:['b']}]}),now);
  assert.equal(structure.state,'warning');
  assert.match(structure.title,/1 项冲突/);
});

test('同步圆点：构建身份比对按 version + digest + schema，忽略纯文档提交导致的 commit 差异',()=>{
  const peer='100.64.0.83:38641';
  const clean={lastOk:now-1000,lastCheck:now-2000,okPeers:1,failedPeers:0,version:'0.9.0',peerVersions:{[peer]:'0.9.0'}};
  const sameDigest={
    ...clean,
    build:{commit:'a'.repeat(40),digest:'0'.repeat(64),schema:38},
    peerBuilds:{[peer]:{commit:'b'.repeat(40),digest:'0'.repeat(64),schema:38}},
  };
  assert.equal(hasPeerBuildMismatch(sameDigest.version,sameDigest.build,sameDigest.peerVersions,sameDigest.peerBuilds),false);
  assert.equal(syncIndicatorState(snapshot(sameDigest),now).state,'ok');

  const diffDigest={
    ...clean,
    build:{commit:'a'.repeat(40),digest:'0'.repeat(64),schema:38},
    peerBuilds:{[peer]:{commit:'a'.repeat(40),digest:'1'.repeat(64),schema:38}},
  };
  assert.equal(hasPeerBuildMismatch(diffDigest.version,diffDigest.build,diffDigest.peerVersions,diffDigest.peerBuilds),true);
  assert.equal(syncIndicatorState(snapshot(diffDigest),now).state,'warning');

  const diffSchema={
    ...clean,
    build:{commit:'a'.repeat(40),digest:'0'.repeat(64),schema:38},
    peerBuilds:{[peer]:{commit:'a'.repeat(40),digest:'0'.repeat(64),schema:39}},
  };
  assert.equal(hasPeerBuildMismatch(diffSchema.version,diffSchema.build,diffSchema.peerVersions,diffSchema.peerBuilds),true);
  assert.equal(syncIndicatorState(snapshot(diffSchema),now).state,'warning');
});

test('同步服务端：处理 /sync/content/ids、/sync/content/ack 与 /sync/push 后触发 stateChanged',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'kasaneri-sync-state-'));
  const verify=createSyncRequestVerifier(join(dir,'requests.sqlite'));
  let changed=0;
  const server=createSyncHttpServer({
    contentSync:true,
    passphrase:()=>'secret-key',
    verify,
    waitForDatabase:async()=>{},
    call:async(action)=>{
      if(action==='syncContentList')return {indexId:'idx-1',seq:1,ids:[]};
      if(action==='syncContentAcknowledge')return true;
      if(action==='syncApplyOps')return {applied:0,conflicts:[]};
      return {};
    },
    getVersion:()=>'0.9.0',
    deviceId:'dev-server',
    promoteLegacyDecisions:async()=>{},
    writeConflicts:async()=>{},
    stateChanged:()=>{changed+=1;},
    onError:()=>{},
  });
  try{
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const port=server.address().port;
    const post=syncPeerPost(`127.0.0.1:${port}`,'secret-key');
    await post('/sync/content/ids',{since:0});
    assert.equal(changed,1);
    await post('/sync/content/ack',{deviceId:'dev-client',indexId:'idx-1',seq:1});
    assert.equal(changed,2);
    await post('/sync/push',{ops:[]});
    assert.equal(changed,3);
  }finally{
    await new Promise(resolve=>server.close(resolve));
    verify.close?.();
    try{rmSync(dir,{recursive:true,force:true});}catch{}
  }
});

test('持续同步失败只更新圆点、悬停说明和无障碍名称，点击仍进入同步管理',async t=>{
 const {mountSyncIndicator}=require('../dist/storage-test.cjs');
 const events={},timeouts=[],notices=[];
 const button={dataset:{},setAttribute(k,v){this[k]=v},addEventListener(k,fn){events[k]=fn}};
 let opened=0;
 global.document={getElementById:()=>button};
 global.window={setTimeout:fn=>timeouts.push(fn),setInterval(){},addEventListener(){}};
 t.after(()=>{delete global.document;delete global.window});
 mountSyncIndicator({read:async()=>snapshot({okPeers:0,failedPeers:1,error:'offline'}),
  notify:msg=>notices.push(msg),openManager:()=>opened++});
 await new Promise(resolve=>setImmediate(resolve));
 for(const callback of timeouts)callback();
 assert.deepEqual(notices,[]);
 assert.equal(button.dataset.state,'error');
 assert.match(button.title,/offline/);
 assert.equal(button['aria-label'],button.title);
 events.click();
 assert.equal(opened,1);
});
