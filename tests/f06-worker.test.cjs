/** F06 手动全局、单组重排确认的真实数据库线程和 IPC 通路。 */
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {Worker}=require('node:worker_threads');
const {mkdtempSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join,resolve}=require('node:path');
const {DatabaseClient,Repository,StudyService}=require('../dist/storage-test.cjs');
const seed=require('./seed-review-history.cjs');

async function fixture(run){
  const root=mkdtempSync(join(tmpdir(),'f06-')),libraryDir=join(root,'library');
  let client,db;
  try{
    db=new Repository(libraryDir);
    const now=Date.now(),parentId=db.ensureDefaultFolder();
    const folderId=db.zones.createContainer('review','deck');
    const study=await StudyService.create(db,()=>now);
    const id=db.create({kind:'cloze',parentId,title:'test',content:'Q',answer:'A'}).node.id;
    study.register(id);
    study.setEnabled(id,true);
    db.zones.moveCards('review',[id],folderId);
    const prior=JSON.parse(db.query('SELECT state FROM review_cards WHERE node_id=?').get(id).state);
    const state={...prior,state:2,reps:2,difficulty:5,stability:20,lastReviewAt:new Date(now-86400000),dueAt:new Date(now)};
    db.query('UPDATE review_cards SET state=?,stage=2,due_at=? WHERE node_id=?').run(JSON.stringify(state),now,id);
    seed(db,id,state);
    db.close();db=null;
    client=new DatabaseClient(new Worker(resolve('dist/worker.cjs'),{
      workerData:{libraryDir,trashDir:join(root,'trash'),locale:'zh-CN'}
    }),()=>{});
    await client.ready;
    const call=(action,payload)=>client.request(action,payload);
    const config=await call('configGet');
    const draft={settings:{...config.settings,rescheduleOnChange:true,desiredRetention:.95,defaultFolderName:'new default'},shortcuts:config.shortcuts};
    const inspect=()=>{
      const {DatabaseSync}=require('node:sqlite');
      const reader=new DatabaseSync(join(libraryDir,'library.sqlite'),{readOnly:true});
      try{
        return {title:reader.prepare('SELECT title FROM nodes WHERE id=?').get(parentId).title,
          due:reader.prepare('SELECT due_at FROM review_cards WHERE node_id=?').get(id).due_at};
      }finally{reader.close()}
    };
    await run({call,config,draft,inspect,folderId,id,libraryDir});
  }finally{
    db?.close();
    await client?.close();
    rmSync(root,{recursive:true,force:true,maxRetries:3});
  }
}

test('F06 Worker rejects malformed scopes, tokens and attempts to swap the draft',()=>fixture(async({call,config,draft,inspect})=>{
  const before=inspect();
  for(const [name,payload] of [['configPreview',{settings:[],shortcuts:{}}],['configPreview',{settings:{}}],
    ['deckConfigPreview',{folderId:' ',overrides:null}],['deckConfigPreview',{folderId:'d',overrides:[]}]]){
    await assert.rejects(call(name,payload),/无效请求/);
  }
  for(const name of ['configConfirm','deckConfigConfirm','configPreviewCancel']){
    for(const payload of [null,[],{}, {token:' '},{token:123},{token:'x',settings:{}}])
      await assert.rejects(call(name,payload),/无效请求/);
  }
  const preview=await call('configPreview',draft);
  await assert.rejects(call('configConfirm',{token:preview.token,...draft}),/无效请求/);
  assert.equal(await call('configPreviewCancel',{token:preview.token}),true);
  assert.deepEqual(await call('configGet'),config);
  assert.deepEqual(inspect(),before);
}));

test('F06 Worker global preview, cancel, confirm, replay and fixed default folder',()=>fixture(async({call,config,draft,inspect})=>{
  const before=inspect();
  assert.equal(await call('configPreview',{...draft,settings:{...draft.settings,rescheduleOnChange:false}}),null);
  await assert.rejects(call('configSave',draft),/预览已失效/);
  const first=await call('configPreview',draft);
  assert.equal(first.summary.total.participating,1);
  assert.deepEqual(inspect(),before);
  assert.equal(await call('configPreviewCancel',{token:first.token}),true);
  assert.equal(await call('configPreviewCancel',{token:first.token}),false);
  await assert.rejects(call('configConfirm',{token:first.token}),/预览已失效/);
  assert.deepEqual(await call('configGet'),config);
  assert.deepEqual(inspect(),before);
  const {token}=await call('configPreview',draft);
  const actual=await call('configConfirm',{token});
  assert.equal(actual.settings.desiredRetention,.95);
  assert.equal(inspect().title,before.title);
  assert.notEqual(inspect().due,before.due);
  await assert.rejects(call('configConfirm',{token}),/预览已失效/);
}));

test('F06 Worker deck preview reads only and cannot be confirmed globally',()=>fixture(async({call,config,folderId,inspect})=>{
  await call('configSave',{settings:{...config.settings,rescheduleOnChange:true},shortcuts:config.shortcuts});
  const before=inspect(),draft={folderId,overrides:{desiredRetention:.97}};
  await assert.rejects(call('deckConfigSave',draft),/预览已失效/);
  const wrong=await call('deckConfigPreview',draft);
  await assert.rejects(call('configConfirm',{token:wrong.token}),/预览已失效/);
  assert.deepEqual(inspect(),before);
  const {token,summary}=await call('deckConfigPreview',draft);
  assert.equal(summary.total.participating,1);
  assert.notEqual((await call('deckConfig',{folderId})).effective.desiredRetention,.97);
  assert.deepEqual(inspect(),before);
  const result=await call('deckConfigConfirm',{token});
  assert.equal(result.effective.desiredRetention,.97);
  assert.notEqual(inspect().due,before.due);
  await assert.rejects(call('deckConfigConfirm',{token}),/预览已失效/);
}));

function setupIpc(call,allowed){
  const code=require('esbuild').buildSync({
    entryPoints:[resolve('src/app/main-requests.ts')],bundle:true,platform:'node',format:'cjs',packages:'external',write:false
  }).outputFiles[0].text;
  const compiled={exports:{}},handlers=new Map(),events=[],themes=[];
  new Function('module','exports','require',code)(compiled,compiled.exports,name=>
    name==='electron'?{ipcMain:{handle:(key,fn)=>handlers.set(key,fn)}}:name==='sharp'?{}:require(name));
  const sender={};
  compiled.exports.registerMainRequests({
    actions:{allowed,studyViewActions:new Set(['configSave','deckConfigSave']),relationViewActions:new Set(),zoneViewActions:new Set()},
    windows:{isOurWindow:x=>x===sender},
    worker:{call,broadcastMain:(...args)=>themes.push(args),notifyLocalChange:action=>events.push(action),broadcastOthers:(target,...args)=>{
      assert.equal(target,sender);events.push(args);
    }}
  });
  const invoke=(name,payload)=>handlers.get('reading:request')({sender},name,payload);
  return {invoke,events,themes};
}

test('日记只在实际创建时触发一次快速同步与跨窗刷新，复用和请求失败不通知',()=>fixture(async({call})=>{
  const {isLocalChangeAction}=require('../dist/storage-test.cjs');
  const {invoke,events}=setupIpc(call,new Set(['openDiary']));
  await assert.rejects(invoke('openDiary',{title:'forged'}));
  assert.deepEqual(events,[]);
  const first=await invoke('openDiary');
  assert.equal(first.created,true);
  assert.deepEqual(events,[
    'create',
    ['reading:synced-content',true],
    ['reading:study-changed',false,true,false],
  ]);
  assert.equal(isLocalChangeAction(events[0]),true);
  events.length=0;
  const repeated=await Promise.all([invoke('openDiary'),invoke('openDiary')]);
  for(const result of repeated){
    assert.equal(result.created,false);
    assert.equal(result.node.id,first.node.id);
  }
  assert.deepEqual(events,[]);
}));

test('F06 IPC forwards actual Worker results and publishes only successful confirmations like saves',()=>fixture(async({call,draft,folderId})=>{
  const allowed=new Set(['configPreview','deckConfigPreview','configConfirm','deckConfigConfirm','configPreviewCancel']);
  const {invoke,events,themes}=setupIpc(call,allowed);
  for(const deck of [false,true]){
    const preview=deck?'deckConfigPreview':'configPreview',confirm=deck?'deckConfigConfirm':'configConfirm';
    const candidate=deck?{folderId,overrides:{desiredRetention:.97}}:draft;
    const cancelled=await invoke(preview,candidate);
    assert.equal(await invoke('configPreviewCancel',{token:cancelled.token}),true);
    await assert.rejects(invoke(confirm,{token:cancelled.token}),/预览已失效/);
    const {token}=await invoke(preview,candidate);
    assert.deepEqual(events,[]);
    assert.deepEqual(themes,[]);
    await invoke(confirm,{token});
    assert.deepEqual(themes.splice(0),deck?[]:[['reading:theme',draft.settings.theme]]);
    assert.deepEqual(events.splice(0),[deck?'deckConfigSave':'configSave',['reading:study-changed',!deck,false,false]]);
    await assert.rejects(invoke(confirm,{token}),/预览已失效/);
    assert.deepEqual(events,[]);
  }
}));

test('F06 Worker rolls back a failed settings write and permits a fresh confirmation',()=>fixture(async({call,config,draft,inspect,libraryDir})=>{
  const {DatabaseSync}=require('node:sqlite');
  const db=new DatabaseSync(join(libraryDir,'library.sqlite'));
  try{
    db.exec("CREATE TRIGGER fail_title BEFORE INSERT ON settings WHEN NEW.key='theme' BEGIN SELECT RAISE(ABORT,'setting-test'); END");
    const before=inspect(),first=await call('configPreview',draft);
    await assert.rejects(call('configConfirm',{token:first.token}),/setting-test/);
    assert.deepEqual(inspect(),before);
    assert.deepEqual(await call('configGet'),config);
    db.exec('DROP TRIGGER fail_title');
    const retry=await call('configPreview',draft);
    await call('configConfirm',{token:retry.token});
    assert.equal(inspect().title,before.title);
    assert.notEqual(inspect().due,before.due);
  }finally{db.close()}
}));
