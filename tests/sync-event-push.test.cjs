const assert=require('node:assert/strict');
const {once}=require('node:events');
const {test}=require('node:test');
const {createChangePush,isLocalChangeAction,createSyncHttpServer,createSyncRequestVerifier,syncPeerPost}=require('../dist/storage-test.cjs');

const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));

test('仅新布局牌组实际保存进入快速推送，预览、取消、旧库和切库不触发',async()=>{
  const {notifyLocalChange}=require('../dist/storage-test.cjs');
  let pushes=0,checks=0,scale='ascending-v1';
  const state={
    config:{enabled:true,peers:[{name:'A',address:'127.0.0.1:10001'}]},passphrase:'local-test',
    shares:{byLibrary:()=>[]},changePush:{notify:()=>{pushes++;}},
    deps:{requirePriorityScale:true,isDatabaseRunning:()=>true,call:async action=>{
      assert.equal(action,'syncPriorityScale');checks++;return scale;
    },writeLog:()=>assert.fail('读取布局失败')},
  };
  notifyLocalChange(state,'deckConfigPreview');
  notifyLocalChange(state,'configPreviewCancel');
  assert.equal(checks,0);
  const save=async()=>{notifyLocalChange(state,'deckConfigSave');await new Promise(setImmediate);};
  await save();
  assert.equal(pushes,1);
  scale='legacy-v1';
  await save();
  assert.equal(pushes,1);
  assert.equal(checks,2);
  scale='ascending-v1';
  const delayed=save();
  state.config.enabled=false;
  await delayed;
  assert.equal(pushes,1);
});

test('只有会改同步索引的动作才算本地改动',()=>{
  for(const action of ['save','setAnchor','move','moveCards','restoreMove','restoreMovedCards','moveAsParent','restoreParentMove','remove','undoCreation','trashRestore','trashPurge','trashCleanup','addCardTag','reviewGrade','reviewUndo',
    'setReadingPosition','configSave','deckConfigSave','enrollReadingCard','undoReadingEnrollment','importAnkiExport','relateMemoryCards','restoreMemoryEdges','restoreCardRelations'])assert.equal(isLocalChangeAction(action),true,action);
  for(const action of ['info','get','catalog','search','nodeStudy','settingGet','settingSet',
    'deckConfigPreview','configPreviewCancel','syncContentList','syncApplyOps','asset'])assert.equal(isLocalChangeAction(action),false,action);
});

test('连续改动合成一轮推送，跑的过程中来的改动补一轮，停掉后不再推',async()=>{
  let pushes=0;
  const releases=[];
  const push=()=>{pushes+=1;return new Promise(resolve=>releases.push(resolve));};
  const controller=createChangePush({push,delayMs:10});
  for(let i=0;i<5;i++)controller.notify();
  await wait(50);
  assert.equal(pushes,1,'连续五下改动只该合成一轮');
  assert.equal(controller.busy(),true);
  controller.notify();
  await wait(30);
  assert.equal(pushes,1,'上一轮还没跑完，不该并着跑');
  releases[0]();
  await wait(50);
  assert.equal(pushes,2,'跑的过程中来的改动要补一轮，不能被吞掉');
  releases[1]();
  await wait(30);
  assert.equal(pushes,2);
  assert.equal(controller.busy(),false);
  controller.stop();
  controller.notify();
  await wait(40);
  assert.equal(pushes,2,'停掉之后不该再推');
});

test('打字过程中不推，停手才推；手一直不停也最多等 maxDelayMs',async()=>{
  let pushes=0;
  const controller=createChangePush({push:async()=>{pushes+=1;},delayMs:40,maxDelayMs:200});
  // 自动保存是每 350 毫秒一次：连续输入时一下都不该推
  const typing=setInterval(()=>controller.notify(),5);
  await wait(120);
  assert.equal(pushes,0,'手还在敲的时候不该推');
  clearInterval(typing);
  await wait(80);
  assert.equal(pushes,1,'停手之后推一轮');
  // 但连续改动超过 maxDelayMs 就不许再等（别被输入饿死）
  const typingAgain=setInterval(()=>controller.notify(),5);
  await wait(400);
  clearInterval(typingAgain);
  assert.ok(pushes>=2,'持续输入超过最长等待也要推一轮');
  controller.stop();
});

test('/sync/notify 让对端立刻排一轮同步，老版本没有这条能力位',async()=>{
  let requested=0;
  const server=createSyncHttpServer({
    contentSync:true,passphrase:()=>'push-secret',verify:createSyncRequestVerifier(':memory:'),
    waitForDatabase:async()=>{},call:async()=>({}),getVersion:()=>'test',deviceId:'peer',
    async promoteLegacyDecisions(){},async writeConflicts(){},requestSync:()=>{requested+=1;},onError(){},
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const base='127.0.0.1:'+server.address().port;
  try{
    assert.deepEqual(await syncPeerPost(base,'push-secret')('/sync/notify',{}),{ok:true});
    assert.equal(requested,1);
    const ping=await syncPeerPost(base,'push-secret')('/sync/ping',{});
    assert.equal(ping.nudge,1,'ping 要带上「认 /sync/notify」的能力位');
    await assert.rejects(syncPeerPost(base,'wrong-secret')('/sync/notify',{}),error=>error.status===401);
  }finally{
    await new Promise(resolve=>server.close(resolve));
  }
});
