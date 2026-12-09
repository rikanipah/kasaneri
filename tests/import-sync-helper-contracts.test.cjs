const assert=require('node:assert/strict');
const {test}=require('node:test');
const {Worker}=require('node:worker_threads');
const {mkdtempSync,rmSync,writeFileSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join,resolve}=require('node:path');
const {DatabaseClient,Repository}=require('../dist/storage-test.cjs');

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

test('worker validates optimizeDeckApply, importAsset and importAnkiExport requests', {timeout:15000}, async()=>await open('import-optimize-contract',async(req,db,root)=>{
  const assetCount=()=>Number(db.query('SELECT COUNT(*) n FROM assets').get().n);
  const nodeCount=()=>Number(db.query('SELECT COUNT(*) n FROM nodes').get().n);
  const initialAssets=assetCount(),initialNodes=nodeCount();

  for(const invalid of [
    null,undefined,[],{},{folderId:''},{folderId:'   '},{folderId:123},{folderId:null},
  ])await assert.rejects(req('optimizeDeckApply',invalid),/Invalid request/,JSON.stringify(invalid));

  for(const invalid of [
    null,undefined,[],{},{path:''},{path:'   '},{path:123},{path:null},{path:'bad\0path'},{path:'a'.repeat(4097)},
  ])await assert.rejects(req('importAsset',invalid),/Invalid request/,JSON.stringify(invalid));
  assert.equal(assetCount(),initialAssets);

  for(const invalid of [
    null,undefined,[],{},{bundle:'/tmp/b'},{media:'/tmp/m'},
    {bundle:'',media:'/tmp/m'},{bundle:'   ',media:'/tmp/m'},{bundle:123,media:'/tmp/m'},
    {bundle:'/tmp/b',media:''},{bundle:'/tmp/b',media:'   '},{bundle:'/tmp/b',media:123},
    {bundle:'/tmp/b\0x',media:'/tmp/m'},{bundle:'/tmp/b',media:'/tmp/m\0x'},
  ])await assert.rejects(req('importAnkiExport',invalid),/Invalid request/,JSON.stringify(invalid));
  assert.equal(assetCount(),initialAssets);
  assert.equal(nodeCount(),initialNodes);

  // 合法路径：本地临时文件导入附件成功落库。
  const sample=join(root,'sample.txt');
  writeFileSync(sample,'hello asset');
  const imported=await req('importAsset',{path:sample});
  assert.equal(imported.size,11);
  assert.equal(assetCount(),initialAssets+1);
}));

test('worker validates sync conflict record and content cursor writes', {timeout:15000}, async()=>await open('sync-helper-contract',async(req,db)=>{
  const validFile='2026-12-02T11-30-00-000Z_0123456789abcdef0123.json';
  const validOp={
    id:'op-1',kind:'fsrs',nodeId:'card-1',reviewedAt:1700000000000,
    rating:3,action:null,algorithmVersion:'ts-fsrs/6.0.0:FSRS-6',
    beforeState:'{}',afterState:'{}',details:'{}',undoneAt:null,
  };
  const validDetail={
    nodeId:'card-1',opId:'op-1',opAt:1700000000000,localAt:1700000000000,
    reason:'older',incoming:validOp,local:null,localState:null,
  };
  const conflictRecords=()=>db.query("SELECT key,value FROM settings WHERE key GLOB 'syncConflictRecord:*'").all();

  for(const invalid of [
    null,undefined,[],{},
    {detail:null,peer:'',file:validFile},
    {detail:{},peer:'',file:validFile},
    {detail:{...validDetail,nodeId:''},peer:'',file:validFile},
    {detail:{...validDetail,opId:''},peer:'',file:validFile},
    {detail:{...validDetail,opAt:NaN},peer:'',file:validFile},
    {detail:{...validDetail,incoming:null},peer:'',file:validFile},
    {detail:{...validDetail,local:'bad'},peer:'',file:validFile},
    {detail:validDetail,peer:123,file:validFile},
    {detail:validDetail,peer:'p'.repeat(201),file:validFile},
    {detail:validDetail,peer:'',file:'../evil.json'},
  ])await assert.rejects(req('syncRememberConflict',invalid),/Invalid request/,JSON.stringify(invalid));
  assert.equal(conflictRecords().length,0);

  assert.equal(await req('syncRememberConflict',{detail:validDetail,peer:'peer-a',file:validFile}),true);
  assert.equal((await req('syncConflictRecords',{includeArchived:true})).length,1);

  for(const invalid of [
    null,undefined,[],{},
    {file:'bad.json',reason:'ok'},{file:123,reason:'ok'},
    {file:validFile,reason:123},{file:validFile,reason:'r'.repeat(501)},
  ])await assert.rejects(req('syncArchiveConflict',invalid),/Invalid request/,JSON.stringify(invalid));
  assert.equal((await req('syncConflictRecords',{includeArchived:true}))[0].archived,false);

  assert.equal(await req('syncArchiveConflict',{file:validFile,reason:'已选择'}),true);
  const archived=(await req('syncConflictRecords',{includeArchived:true}))[0];
  assert.equal(archived.archived,true);
  assert.equal(archived.reason,'已选择');

  // 游标与回执写入边界：非对象、空标识、超长标识、负数/小数/字符串序号一律拒绝。
  const peerSeqRows=()=>db.query('SELECT * FROM sync_content_peer_seq').all();
  for(const action of ['syncContentPeerSeqSave','syncContentAcknowledge']){
    for(const invalid of [
      null,undefined,[],{},
      {deviceId:'',indexId:'idx-1',seq:0},
      {deviceId:'   ',indexId:'idx-1',seq:0},
      {deviceId:123,indexId:'idx-1',seq:0},
      {deviceId:'d'.repeat(201),indexId:'idx-1',seq:0},
      {deviceId:'peer-a',indexId:'',seq:0},
      {deviceId:'peer-a',indexId:123,seq:0},
      {deviceId:'peer-a',indexId:'i'.repeat(201),seq:0},
      {deviceId:'peer-a',indexId:'idx-1',seq:-1},
      {deviceId:'peer-a',indexId:'idx-1',seq:1.5},
      {deviceId:'peer-a',indexId:'idx-1',seq:'1'},
    ])await assert.rejects(req(action,invalid),/Invalid request/,`${action}: ${JSON.stringify(invalid)}`);
  }
  assert.equal(peerSeqRows().length,0);

  assert.equal(await req('syncContentPeerSeqSave',{deviceId:'peer-a',indexId:'idx-1',seq:7}),true);
  assert.equal(await req('syncContentPeerSeq',{deviceId:'peer-a',indexId:'idx-1'}),7);

  const list=await req('syncContentList',{since:0});
  assert.equal(await req('syncContentAcknowledge',{deviceId:'peer-a',indexId:'wrong-index',seq:0}),false);
  assert.equal(await req('syncContentAcknowledge',{deviceId:'peer-a',indexId:list.indexId,seq:list.lastSeq+1}),false);
  assert.equal(await req('syncContentAcknowledge',{deviceId:'peer-a',indexId:list.indexId,seq:list.lastSeq}),true);
}));
