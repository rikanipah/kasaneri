const assert=require('node:assert/strict');
const {test}=require('node:test');
const {Worker}=require('node:worker_threads');
const {mkdtempSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join,resolve}=require('node:path');
const {DatabaseClient,Repository}=require('../dist/storage-test.cjs');

async function open(name,run){
  const root=mkdtempSync(join(tmpdir(),'worker-'+name+'-')),libraryDir=join(root,'library');
  const client=new DatabaseClient(new Worker(resolve('dist/worker.cjs'),{
    workerData:{libraryDir,trashDir:join(root,'trash'),locale:'en'},
  }),()=>{});
  let db;
  try{
    await client.ready;
    db=new Repository(libraryDir);
    await run(client.request.bind(client),db);
  }finally{db?.close();await client.close();rmSync(root,{recursive:true,force:true});}
}

test('worker validates card tag writes and rolls multi-tag writes back on failure', {timeout:15000}, async()=>await open('tag-contract',async(req,db)=>{
  const create=async data=>(await req('create',data)).node;
  const folder=await create({kind:'folder',title:'Fixture'});
  const card=await create({kind:'cloze',parentId:folder.id,title:'Card',content:'Q',answer:'A'});
  const tags=()=>req('cardTags',{id:card.id});
  const allRows=()=>db.query('SELECT node_id,tag FROM node_tags ORDER BY node_id,tag').all().map(row=>({...row}));
  const initial=allRows();

  for(const invalid of [
    null,undefined,[],{id:card.id},{tag:'ok'},
    {id:1,tag:'ok'},{id:'',tag:'ok'},{id:null,tag:'ok'},
    {id:card.id,tag:123},{id:card.id,tag:true},{id:card.id,tag:null},{id:card.id,tag:{a:1}},{id:card.id,tag:['a']},
  ])await assert.rejects(req('addCardTag',invalid),/Invalid request/,JSON.stringify(invalid));
  for(const invalid of [
    null,undefined,[],{id:card.id},{tag:'ok'},
    {id:1,tag:'ok'},{id:'',tag:'ok'},{id:null,tag:'ok'},
    {id:card.id,tag:123},{id:card.id,tag:true},{id:card.id,tag:null},{id:card.id,tag:{a:1}},
    {id:card.id,tag:''},{id:card.id,tag:'   '},
  ])await assert.rejects(req('removeCardTag',invalid),/Invalid request/,JSON.stringify(invalid));
  assert.deepEqual(allRows(),initial);

  // 空串与纯空白保持旧行为：不写行，返回 0。
  assert.equal(await req('addCardTag',{id:card.id,tag:''}),0);
  assert.equal(await req('addCardTag',{id:card.id,tag:'  \t\n '}),0);
  assert.deepEqual(await tags(),[]);
  await assert.rejects(req('addCardTag',{id:folder.id,tag:'ok'}),/Card not found|卡片不存在/);
  await assert.rejects(req('removeCardTag',{id:card.id,tag:'two words'}),/space|空格/);

  // 多标签写入在同一事务内：第二条触发失败时，第一条一起回滚。
  db.db.exec("CREATE TRIGGER reject_second_tag BEFORE INSERT ON node_tags WHEN NEW.tag='boom' BEGIN SELECT RAISE(ABORT,'tag fixture failure'); END");
  try{
    await assert.rejects(req('addCardTag',{id:card.id,tag:'first boom'}),/tag fixture failure/);
    assert.deepEqual(await tags(),[]);
  }finally{db.db.exec('DROP TRIGGER reject_second_tag');}

  assert.equal(await req('addCardTag',{id:card.id,tag:'ok  tag'}),2);
  assert.deepEqual(await tags(),['ok','tag']);
  assert.equal(await req('addCardTag',{id:card.id,tag:'hold leech'}),2);
  assert.deepEqual(await tags(),['hold','leech','ok','tag']);
  assert.equal(await req('removeCardTag',{id:card.id,tag:'ok'}),true);
  assert.equal(await req('removeCardTag',{id:card.id,tag:'hold'}),true);
  assert.equal(await req('removeCardTag',{id:card.id,tag:'leech'}),true);
  assert.deepEqual(await tags(),['tag']);
}));

test('worker validates setting writes and keeps sync settings saves atomic', {timeout:15000}, async()=>await open('setting-contract',async(req,db)=>{
  const settingsSnapshot=()=>db.query('SELECT key,value FROM settings ORDER BY key').all().map(row=>({...row}));
  const initial=settingsSnapshot();
  const oversized='x'.repeat(70000);

  for(const invalid of [
    null,undefined,[],{},{key:'fontSize'},{value:16},
    {key:'',value:1},{key:'   ',value:1},{key:123,value:1},{key:null,value:1},
    {key:'bad key',value:1},{key:'syncDecision:["a","b"]',value:1},{key:'中文键',value:1},
    {key:'a'.repeat(161),value:1},{key:'fontSize',value:undefined},{key:'fontSize',value:oversized},
  ])await assert.rejects(req('settingSet',invalid),/Invalid request/,JSON.stringify(invalid));
  assert.deepEqual(settingsSnapshot(),initial);

  await req('settingSet',{key:'fontSize',value:20});
  await req('settingSet',{key:'defaultTopicFolder',value:null});
  await req('settingSet',{key:'syncResolution:2026-12-02T10-00-00-000Z_0123456789abcdef0123.json',value:{choice:'local'}});
  assert.equal(await req('settingGet',{key:'fontSize'}),20);
  assert.equal(await req('settingGet',{key:'defaultTopicFolder'}),null);
  assert.deepEqual(await req('settingGet',{key:'syncResolution:2026-12-02T10-00-00-000Z_0123456789abcdef0123.json'}),{choice:'local'});

  const validSync=()=>({
    config:{enabled:true,startEnabled:false,port:38641,peers:[{address:'192.168.1.2:38641',name:'Test-PC'},{address:'100.64.0.1:38641'}]},
    secret:{pass:'c2VjcmV0'},
    name:'DESKTOP-TEST',
  });
  const syncKeys=()=>['syncSettings','syncSecret','syncDeviceName'].map(key=>db.getSetting(key));
  const beforeSync=syncKeys();

  for(const invalid of [
    null,undefined,[],{},
    {...validSync(),config:null},
    {...validSync(),config:{...validSync().config,enabled:'true'}},
    {...validSync(),config:{...validSync().config,startEnabled:1}},
    {...validSync(),config:{...validSync().config,port:1023}},
    {...validSync(),config:{...validSync().config,port:65536}},
    {...validSync(),config:{...validSync().config,port:38641.5}},
    {...validSync(),config:{...validSync().config,port:'38641'}},
    {...validSync(),config:{...validSync().config,peers:'x'}},
    {...validSync(),config:{...validSync().config,peers:[null]}},
    {...validSync(),config:{...validSync().config,peers:[{address:''}]}},
    {...validSync(),config:{...validSync().config,peers:[{address:'   '}]}},
    {...validSync(),config:{...validSync().config,peers:[{address:'1.2.3.4:38641',name:123}]}},
    {...validSync(),config:{...validSync().config,peers:Array.from({length:51},(_,i)=>({address:`10.0.0.${i}:38641`}))}},
    {...validSync(),secret:null},
    {...validSync(),secret:{pass:123}},
    {...validSync(),name:''},
    {...validSync(),name:'   '},
    {...validSync(),name:123},
    {...validSync(),name:'n'.repeat(81)},
  ])await assert.rejects(req('syncSaveSettings',invalid),/Invalid request/,JSON.stringify(invalid));
  assert.deepEqual(syncKeys(),beforeSync);

  // 事务原子性：第三个键写失败时，前两个键也不能落库。
  db.db.exec("CREATE TRIGGER reject_device_name BEFORE INSERT ON settings WHEN NEW.key='syncDeviceName' BEGIN SELECT RAISE(ABORT,'sync setting failure'); END");
  try{
    await assert.rejects(req('syncSaveSettings',validSync()),/sync setting failure/);
    assert.deepEqual(syncKeys(),beforeSync);
  }finally{db.db.exec('DROP TRIGGER reject_device_name');}

  await req('syncSaveSettings',validSync());
  assert.deepEqual(syncKeys(),[
    {enabled:true,startEnabled:false,port:38641,peers:[{address:'192.168.1.2:38641',name:'Test-PC'},{address:'100.64.0.1:38641',name:'100.64.0.1:38641'}]},
    {pass:'c2VjcmV0'},
    'DESKTOP-TEST',
  ]);
  // 允许空口令（关闭签名校验）。
  await req('syncSaveSettings',{...validSync(),secret:{pass:''}});
  assert.deepEqual(db.getSetting('syncSecret'),{pass:''});
}));

test('窗口设置与 Worker 内部配置分开，禁止通用写入覆盖学习或同步凭据', async () => {
  const handlers = new Map(), forwarded = [];
  const code = require('esbuild').buildSync({
    entryPoints: [resolve('src/app/main-requests.ts')], bundle:true, platform:'node',
    format:'cjs', packages:'external', write:false,
  }).outputFiles[0].text;
  const mod = { exports: {} };
  new Function('module','exports','require',code)(mod,mod.exports,name =>
    name === 'electron' ? {ipcMain:{handle:(name,fn)=>handlers.set(name,fn)}} : name === 'sharp' ? {} : require(name));
  mod.exports.registerMainRequests({
    actions:{allowed:new Set(['settingGet','settingSet']),relationViewActions:new Set(),zoneViewActions:new Set(),studyViewActions:new Set()},
    windows:{isOurWindow:()=>true},
    worker:{call:async(action, payload)=>{forwarded.push([action,payload.key])}, notifyLocalChange:()=>{}},
  });
  const request = (action,key) => handlers.get('reading:request')({sender:{}},action,{key,value:1});
  for(const action of ['settingGet','settingSet']){
    for(const key of ['studySettings','backupSettings','syncSettings','syncSecret','syncDeviceName',
      'syncPointHistoryV1:x','kindPointMove:x','syncResolution:example.json','cardViewState:','cardReadingPoints:','unknown']){
      await assert.rejects(request(action,key),/Invalid request|无效请求/i);
    }
  }
  assert.deepEqual(forwarded,[]);
  for(const key of ['browserFilterLayout','browserSplit','browserEditorWidth','browserColumns','browserColumnWidths',
    'contextMenuLayouts','defaultTopicFolder','diaryFolder','directoryCollapsed','fontSize','sidebarWidth',
    'lastNode','directoryTypes','cardReadingPoints:id','cardViewState:id','highlights:id','cardSplit:id']){
    for(const action of ['settingGet','settingSet']){
      await request(action,key);
      assert.deepEqual(forwarded.at(-1),[action,key]);
    }
  }
});

test('内部备份和同步配置保留，Worker 通用动作拒绝未授权的键', async()=>open('settings-access',async(req,db)=>{
  const snapshot=()=>db.query('SELECT key,value FROM settings ORDER BY key').all();
  const initial=snapshot();
  for(const key of ['studySettings','syncSecret','syncDeviceName','syncDecision:x','kindPointMove:x','unknown']){
    await assert.rejects(req('settingSet',{key,value:1}),/Invalid request/i);
  }
  for(const key of ['studySettings','kindPointMove:x','unknown']){
    await assert.rejects(req('settingGet',{key}),/Invalid request/i);
  }
  assert.deepEqual(snapshot(),initial);
  for(const key of ['backupSettings','syncSettings']){
    await req('settingSet',{key,value:{enabled:false}});
    assert.deepEqual(await req('settingGet',{key}),{enabled:false});
  }
  for(const key of ['syncDeviceName','syncSecret']){
    assert.deepEqual(await req('settingGet',{key}),db.getSetting(key));
  }
}));
