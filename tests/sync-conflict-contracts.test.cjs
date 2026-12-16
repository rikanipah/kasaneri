const assert=require('node:assert/strict');
const {test}=require('node:test');
const {Worker}=require('node:worker_threads');
const {mkdtempSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join,resolve}=require('node:path');
const {
  DatabaseClient,Repository,StudyService,
  makeContentVersion,collectSyncIds,collectSyncOps,settingsHash,
}=require('../dist/storage-test.cjs');

async function open(name,run){
  const root=mkdtempSync(join(tmpdir(),'worker-'+name+'-')),libraryDir=join(root,'library');
  const client=new DatabaseClient(new Worker(resolve('dist/worker.cjs'),{
    workerData:{libraryDir,trashDir:join(root,'trash'),locale:'en',contentSync:true},
  }),()=>{});
  const db=new Repository(libraryDir);
  try{
    await client.ready;
    await run(client.request.bind(client),db,root);
  }finally{db.close();await client.close();rmSync(root,{recursive:true,force:true});}
}

test('worker validates settingGet and syncSettingsResolve without coercing invalid choices', {timeout:15000}, async()=>await open('setting-read-conflict',async(req,db)=>{
  for(const invalid of [
    null,undefined,[],{},
    {key:''},{key:'   '},{key:123},{key:null},{key:'bad key'},
    {key:'syncDecision:["a","b"]'},{key:'中文键'},{key:'a'.repeat(161)},
  ])await assert.rejects(req('settingGet',invalid),/Invalid request/,JSON.stringify(invalid));

  await req('settingSet',{key:'fontSize',value:18});
  assert.equal(await req('settingGet',{key:'fontSize'}),18);

  // 制造真实的 dayStartHour 设置冲突：本地改为 5，远端发来不以本地为祖先的 6。
  const current=await req('configGet');
  await req('configSave',{settings:{...current.settings,dayStartHour:5},shortcuts:current.shortcuts});
  const remoteSnapshot={
    key:'dayStartHour',value:6,updatedAt:Date.now()+1000,deviceId:'peer-dev',
    valueHash:settingsHash(6),ancestors:[],
  };
  const received=await req('syncSettingsReceive',{snapshots:[remoteSnapshot],peer:'peer-dev',deviceId:'local-dev'});
  assert.equal(received.conflicts.length,1);
  const [shown]=await req('syncSettingsConflicts');
  assert.equal(shown.key,'dayStartHour');
  assert.match(shown.choiceKey,/^settingChoice:[a-f0-9]{64}$/);

  // 旧版把 choice:'typo' 静默折成 'local' 直接解掉冲突；新版必须拒为 Invalid request 并保持冲突未解。
  for(const invalid of [
    null,undefined,[],{},
    {key:'',choice:'local'},{key:'notASyncKey',choice:'local'},{key:123,choice:'local'},
    {key:'dayStartHour'},{key:'dayStartHour',choice:'typo'},{key:'dayStartHour',choice:'incoming'},
    {key:'dayStartHour',choice:1},{key:'dayStartHour',choice:null},
    {key:'dayStartHour',choice:'remote',deviceId:''},{key:'dayStartHour',choice:'remote',deviceId:'   '},
    {key:'dayStartHour',choice:'remote',deviceId:123},
    {key:'dayStartHour',choice:'remote'},
    {key:shown.choiceKey,choice:'typo'},
    {key:shown.choiceKey,choice:'remote',deviceId:'   '},
    {key:shown.choiceKey,choice:'remote',deviceId:123},
  ])await assert.rejects(req('syncSettingsResolve',invalid),/Invalid request/,JSON.stringify(invalid));
  assert.equal((await req('syncSettingsConflicts')).length,1);
  assert.equal((await req('configGet')).settings.dayStartHour,5);

  const resolved=await req('syncSettingsResolve',{key:shown.choiceKey,choice:'remote',deviceId:'local-dev'});
  assert.equal(resolved.value,6);
  assert.deepEqual(await req('syncSettingsConflicts'),[]);
  assert.equal((await req('configGet')).settings.dayStartHour,6);
}));

test('全局额度冲突显示 25，变为 32 后旧按钮拒绝；本机变更也必须重选',async()=>open('sync-preview',async req=>{
  const local=async newPerDay=>{
    const cfg=await req('configGet');
    await req('configSave',{settings:{...cfg.settings,newPerDay},shortcuts:cfg.shortcuts});
  };
  const send=value=>req('syncSettingsReceive',{snapshots:[{key:'newPerDay',value,valueHash:settingsHash(value),
    updatedAt:1000+value,deviceId:'peer',ancestors:[]}],deviceId:'here'});
  const view=async()=> (await req('syncSettingsConflicts')).find(item=>item.key==='newPerDay');
  const choose=(item,choice)=>req('syncSettingsResolve',{key:item.choiceKey,choice});
  await local(12);await send(25);
  const shown=await view();
  assert.equal(shown.remote.value,25);
  await send(32);
  await assert.rejects(choose(shown,'remote'),/setting conflict changed/);
  assert.equal((await req('configGet')).settings.newPerDay,12);
  const updated=await view();
  assert.equal(updated.remote.value,32);
  assert.notEqual(updated.choiceKey,shown.choiceKey);
  await local(14);
  await assert.rejects(choose(updated,'local'),/setting conflict changed/);
  const fresh=await view();
  assert.equal(fresh.local.value,14);
  await choose(fresh,'remote');
  assert.equal((await req('configGet')).settings.newPerDay,32);
  assert.deepEqual(await req('syncSettingsConflicts'),[]);
  await assert.rejects(choose(fresh,'remote'));
}));

test('worker validates syncChooseContent and syncDiscardContent payloads', {timeout:15000}, async()=>await open('content-conflict-contract',async(req,db)=>{
  const create=async data=>(await req('create',data)).node;
  const folder=await create({kind:'folder',title:'Fixture'});
  const cardA=await create({kind:'topic',parentId:folder.id,title:'Card A',content:'Base A'});
  const cardB=await create({kind:'topic',parentId:folder.id,title:'Card B',content:'Base B'});

  // 先把本机初始版本写入版本表，再注入对端同父分叉版本并本地再改一次，形成真实双头冲突。
  const listed=await req('syncContentList',{since:0});
  const baseVersions=await req('syncContentRead',{ids:listed.entries.map(e=>e.id)});
  const baseA=baseVersions.find(v=>v.nodeId===cardA.id).id;
  const baseB=baseVersions.find(v=>v.nodeId===cardB.id).id;
  const remoteA=makeContentVersion(cardA.id,[baseA],{
    kind:'topic',parentId:folder.id,sourceId:null,title:'Peer A',content:'From Peer A',answer:'',anchor:null,position:cardA.position,priority:null,
  },Date.now()+1000);
  const remoteB=makeContentVersion(cardB.id,[baseB],{
    kind:'topic',parentId:folder.id,sourceId:null,title:'Peer B',content:'From Peer B',answer:'',anchor:null,position:cardB.position,priority:null,
  },Date.now()+1000);
  await req('save',{id:cardA.id,content:'Local A',answer:'',revision:cardA.revision});
  await req('save',{id:cardB.id,content:'Local B',answer:'',revision:cardB.revision});
  await req('syncContentReceive',{versions:[remoteA,remoteB]});
  await req('syncContentApply',{protectedIds:[]});

  const conflicts=await req('syncContentConflicts');
  const conflictA=conflicts.find(item=>item.nodeId===cardA.id);
  const conflictB=conflicts.find(item=>item.nodeId===cardB.id);
  assert.ok(conflictA&&conflictA.versions.length===2);
  assert.ok(conflictB&&conflictB.versions.length===2);
  const headsA=conflictA.versions.map(v=>v.id);
  const fakeHex='a'.repeat(64);
  const versionCount=()=>Number(db.query('SELECT COUNT(*) n FROM sync_content_versions').get().n);
  const beforeCount=versionCount();

  for(const invalid of [
    null,undefined,[],{},
    {nodeId:'',heads:headsA,selected:headsA[0]},
    {nodeId:'   ',heads:headsA,selected:headsA[0]},
    {nodeId:123,heads:headsA,selected:headsA[0]},
    {nodeId:cardA.id,heads:'not-array',selected:headsA[0]},
    {nodeId:cardA.id,heads:[headsA[0]],selected:headsA[0]},
    {nodeId:cardA.id,heads:[headsA[0],headsA[0]],selected:headsA[0]},
    {nodeId:cardA.id,heads:[headsA[0],'bad-id'],selected:headsA[0]},
    {nodeId:cardA.id,heads:headsA,selected:'bad-id'},
    {nodeId:cardA.id,heads:headsA,selected:fakeHex},
  ])await assert.rejects(req('syncChooseContent',invalid),/Invalid request/,JSON.stringify(invalid));

  for(const invalid of [
    null,undefined,[],{},{nodeId:''},{nodeId:'   '},{nodeId:123},{nodeId:null},
    {nodeId:cardB.id,heads:null},{nodeId:cardB.id,heads:[]},{nodeId:cardB.id,heads:[fakeHex,fakeHex]},
    {nodeId:cardB.id,heads:[remoteB.id,'bad-id']},
  ])await assert.rejects(req('syncDiscardContent',invalid),/Invalid request/,JSON.stringify(invalid));
  await assert.rejects(req('syncDiscardContent',{nodeId:cardB.id}),/已经变化|card versions changed/);
  await assert.rejects(req('syncDiscardContent',{nodeId:cardB.id,heads:headsA}),/已经变化|card versions changed/);
  assert.equal(versionCount(),beforeCount);

  const chosen=await req('syncChooseContent',{nodeId:cardA.id,heads:headsA,selected:remoteA.id});
  assert.equal(chosen.status,'applied');
  assert.equal((await req('get',{id:cardA.id})).title,'Peer A');

  const discarded=await req('syncDiscardContent',{nodeId:cardB.id,heads:conflictB.versions.map(v=>v.id)});
  assert.equal(discarded.status,'applied');
  assert.equal(await req('get',{id:cardB.id}),null);
  assert.deepEqual(await req('syncContentConflicts'),[]);
}));

test('worker validates syncResolveConflict payloads before applying schedule choice', {timeout:15000}, async()=>await open('schedule-conflict-contract',async(req,db,root)=>{
  const create=async data=>(await req('create',data)).node;
  const folder=await create({kind:'folder',title:'Fixture'});
  const card=await create({kind:'cloze',parentId:folder.id,title:'Cloze',content:'Q',answer:'A'});
  await req('setStudyEnabled',{id:card.id,enabled:true});

  // 在隔离对端库构造同一张检测卡的不同评分，产生真实的 diverged 排程冲突。
  const peerDir=join(root,'peer');
  const peerDb=new Repository(peerDir);
  let incomingOps;
  try{
    peerDb.importData([
      {id:folder.id,sourceId:null,kind:'folder',parentId:null,folderId:folder.id,title:folder.title,content:'',answer:'',position:folder.position},
      {id:card.id,sourceId:null,kind:'cloze',parentId:folder.id,folderId:folder.id,title:card.title,content:'Q',answer:'A',position:card.position},
    ],'test');
    const peerStudy=await StudyService.create(peerDb,()=>1700000001000);
    peerStudy.setEnabled(card.id,true);
    const snap=peerStudy.start(null,'cards');
    peerStudy.grade({sessionId:snap.sessionId,token:snap.item.token,revision:snap.item.revision,rating:4});
    incomingOps=collectSyncOps(peerDb,collectSyncIds(peerDb,true));
  }finally{peerDb.close();}

  // 本机也评一次（Again），然后接收对端评分触发冲突。
  const deck=await req('zoneCreateContainer',{zone:'review',title:'Fixture deck'});
  await req('zoneMoveCards',{zone:'review',cardIds:[card.id],containerId:deck});
  const localSnap=await req('reviewStart',{folderId:deck,mode:'cards'});
  await req('reviewGrade',{sessionId:localSnap.sessionId,token:localSnap.item.token,revision:localSnap.item.revision,rating:1});
  const applied=await req('syncApplyOps',{ops:incomingOps});
  const conflict=applied.conflicts.find(item=>item.nodeId===card.id&&item.local&&item.incoming);
  assert.ok(conflict);

  const validFile='2026-12-02T11-00-00-000Z_0123456789abcdef0123.json';
  const beforeRow=db.query('SELECT state,due_at,stage FROM review_cards WHERE node_id=?').get(card.id);

  for(const invalid of [
    null,undefined,[],{},
    {file:'../evil.json',choice:'local',conflict},
    {file:'bad.json',choice:'local',conflict},
    {file:123,choice:'local',conflict},
    {file:validFile,choice:'typo',conflict},
    {file:validFile,choice:'remote',conflict},
    {file:validFile,choice:1,conflict},
    {file:validFile,choice:'local',conflict:null},
    {file:validFile,choice:'local',conflict:{...conflict,nodeId:''}},
    {file:validFile,choice:'local',conflict:{...conflict,local:null}},
    {file:validFile,choice:'local',conflict:{...conflict,incoming:null}},
    {file:validFile,choice:'local',conflict:{...conflict,local:{...conflict.local,kind:'memory'}}},
    {file:validFile,choice:'local',conflict:{...conflict,incoming:{...conflict.incoming,afterState:123}}},
    {file:validFile,choice:'local',conflict:{...conflict,incoming:{...conflict.incoming,reviewedAt:NaN}}},
  ])await assert.rejects(req('syncResolveConflict',invalid),/Invalid request/,JSON.stringify(invalid));
  assert.deepEqual(db.query('SELECT state,due_at,stage FROM review_cards WHERE node_id=?').get(card.id),beforeRow);

  const resolution=await req('syncResolveConflict',{file:validFile,choice:'incoming',conflict});
  assert.equal(resolution.choice,'incoming');
  assert.equal(resolution.operationId,conflict.incoming.id);
  const afterRow=db.query('SELECT state,due_at,stage FROM review_cards WHERE node_id=?').get(card.id);
  const expectedState=conflict.incoming.kind==='schedule'
    ? JSON.parse(conflict.incoming.afterState).review.state
    : conflict.incoming.afterState;
  assert.equal(afterRow.state,expectedState);
  assert.deepEqual(db.getSetting('syncResolution:'+validFile),resolution);
}));
