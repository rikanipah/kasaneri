const assert=require('node:assert/strict');
const {test}=require('node:test');
const {Worker}=require('node:worker_threads');
const {mkdtempSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join,resolve}=require('node:path');
const {DatabaseClient}=require('../dist/storage-test.cjs');

async function client(root,name){
 const worker=new Worker(resolve('dist/worker.cjs'),{
  workerData:{libraryDir:join(root,name),trashDir:join(root,name+'-trash'),locale:'en'},
 });
 const connection=new DatabaseClient(worker,()=>{});
 await connection.ready;
 return connection;
}

test('worker validates content saves and anchor snapshots without mutating the card', {timeout:10000}, async()=>{
 const root=mkdtempSync(join(tmpdir(),'worker-save-contract-'));
 const connection=await client(root,'library');
 try{
  await client.ready;
  const request=(action,payload)=>connection.request(action,payload);
  const folder=(await request('create',{kind:'folder',title:'Fixture'})).node;
  const source=(await request('create',{kind:'cloze',parentId:folder.id,title:'Source',content:'Question',answer:'Answer'})).node;
  const child=(await request('create',{kind:'material',parentId:source.id,title:'Child',content:'Child',from:0,to:7,revision:source.revision})).node;
  const read=async()=>request('get',{id:source.id});
  const valid={id:source.id,revision:source.revision,content:'Question',answer:'Answer'};
  const validAnchor={id:child.id,directed:false,section:'question',ranges:[{start:0,end:5}]};
  for(const invalid of [
   null,{...valid,id:1},{...valid,revision:'0'},{...valid,revision:-1},{...valid,revision:1.5},
   {...valid,content:1},{...valid,answer:null},
   {...valid,documents:{content:{text:'X',objects:[]}}},
   {...valid,documents:{content:{text:'X',objects:[{}]},answer:{text:'',objects:[]}}},
   {...valid,anchors:'ranges'},{...valid,anchors:[{...validAnchor,directed:0}]},
   {...valid,anchors:[{...validAnchor,ranges:null}]},
   {...valid,anchors:[{...validAnchor,ranges:[{start:-1,end:1}]}]},
   {...valid,anchors:[{...validAnchor,ranges:[{start:2,end:2}]}]},
   {...valid,anchors:[{...validAnchor,expected:null}]},
  ])await assert.rejects(request('save',invalid),/Invalid request/,JSON.stringify(invalid));
  let before=await read();
  assert.equal(before.content,'Question');
  assert.equal(before.answer,'Answer');
  assert.equal(before.revision,source.revision);
  assert.equal(before.anchor,null);
  await assert.rejects(request('save',{...valid,revision:source.revision+1}),/changed elsewhere|已在其他位置修改/);
  assert.deepEqual(await read(),before);
  const saved=await request('save',{...valid,content:'Changed',answer:'Still answer'});
  assert.equal(saved.revision,source.revision+1);
  before=await read();
  assert.equal(before.content,'Changed');
  assert.equal(before.answer,'Still answer');
  assert.equal(before.revision,saved.revision);
 }finally{await connection.close();rmSync(root,{recursive:true,force:true});}
});

test('worker validates kind changes and leaves stale or malformed requests untouched', {timeout:10000}, async()=>{
 const root=mkdtempSync(join(tmpdir(),'worker-kind-contract-'));
 const connection=await client(root,'library');
 try{
  await client.ready;
  const request=(action,payload)=>connection.request(action,payload);
  const folder=(await request('create',{kind:'folder',title:'Fixture'})).node;
  const card=(await request('create',{kind:'cloze',parentId:folder.id,title:'Card',content:'Question',answer:'Answer'})).node;
  const read=async()=>request('get',{id:card.id});
  for(const invalid of [null,{id:1,kind:'material'},{id:card.id,kind:'folder'},{id:card.id,kind:'typo'}])
   await assert.rejects(request('changeKind',invalid),/Invalid request|card type is invalid/);
  assert.equal((await read()).kind,'cloze');
  const changed=await request('changeKind',{id:card.id,kind:'material'});
  assert.equal(changed.kind,'material');
  assert.equal(changed.content,'Question\n\n---\n\nAnswer');
  assert.equal(changed.answer,'');
 }finally{await connection.close();rmSync(root,{recursive:true,force:true});}
});

test('worker validates highlight conversion and keeps an invalid request unchanged', {timeout:10000}, async()=>{
 const root=mkdtempSync(join(tmpdir(),'worker-convert-contract-'));
 const connection=await client(root,'library');
 try{
  await client.ready;
  const request=(action,payload)=>connection.request(action,payload);
  const folder=(await request('create',{kind:'folder',title:'Fixture'})).node;
  const source=(await request('create',{kind:'cloze',parentId:folder.id,title:'Source',content:'Question',answer:''})).node;
  const target=(await request('create',{kind:'material',parentId:source.id,title:'Target',content:'Target'})).node;
  const set=await request('setAnchor',{id:target.id,from:0,to:6,sourceId:source.id,sourceRevision:source.revision,section:'question'});
  assert.deepEqual(set,{quote:'Questi',start:0});
  const valid={sourceId:source.id,targetId:target.id,relation:'child',section:'question',revision:source.revision,directed:false};
  for(const invalid of [
   null,{...valid,sourceId:1},{...valid,targetId:''},{...valid,relation:'other'},
   {...valid,revision:null},{...valid,section:'other'},{...valid,directed:1},
  ])await assert.rejects(request('convertHighlight',invalid),/Invalid request/);
  assert.equal((await request('get',{id:target.id})).anchor.quote,'Questi');
  assert.equal(await request('convertHighlight',valid),true);
  const changed=await request('get',{id:target.id});
  assert.equal(changed.anchor,null);
  const relations=await request('cardRelations',{id:source.id});
  assert.equal(relations.some(row=>[row.parentId,row.childId].includes(target.id)&&row.kind==='related'),true);
 }finally{await connection.close();rmSync(root,{recursive:true,force:true});}
});

