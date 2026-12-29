const assert=require('node:assert/strict');
const {test}=require('node:test');
const {Worker}=require('node:worker_threads');
const {mkdtempSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join,resolve}=require('node:path');
const {DatabaseClient}=require('../dist/storage-test.cjs');

async function startClient(root,name){
 const worker=new Worker(resolve('dist/worker.cjs'),{
  workerData:{libraryDir:join(root,name),trashDir:join(root,name+'-trash'),locale:'en'},
 });
 const connection=new DatabaseClient(worker,()=>{});
 await connection.ready;
 return connection;
}

test('worker validates node creation and keeps malformed selection payloads atomic', {timeout:10000}, async()=>{
 const root=mkdtempSync(join(tmpdir(),'worker-create-contract-'));
 const connection=await startClient(root,'library');
 try{
  await connection.ready;
  const request=(action,payload)=>connection.request(action,payload);
  const count=async()=>Number((await request('nodeMetadata',{id:'none'})??{n:0}).n);
  const folder=(await request('create',{kind:'folder',parentId:null,title:'Fixture'})).node;
  const source=(await request('create',{kind:'cloze',parentId:folder.id,title:'Source',content:'Question',answer:'Answer'})).node;
  const valid={parentId:folder.id,kind:'material',content:'Body'};
  const invalid=[
   null,{kind:'topic'},{parentId:1,kind:'topic'},
   {...valid,kind:'other'},{...valid,title:''},{...valid,title:5},
   {...valid,content:1},{...valid,answer:null},
   {...valid,documents:{content:{text:'X',objects:[]}}},
   {...valid,documents:{content:{text:'X',objects:[{}]},answer:{text:'',objects:[]}}},
   {...valid,from:0},{...valid,to:0},{...valid,from:-1,to:1},{...valid,from:2,to:1},
   {...valid,from:0,to:1,revision:'0'},{...valid,from:0,to:1,revision:1.5},
   {...valid,from:0,to:1,section:'other'},{...valid,sourceId:1},
   {...valid,prerequisite:'other'},{...valid,prerequisite:'child'},
   {...valid,wrapId:null},
  ];
  const before=await request('children',{id:folder.id});
  for(const payload of invalid)await assert.rejects(request('create',payload),/Invalid request/,JSON.stringify(payload));
  assert.deepEqual(await request('children',{id:folder.id}),before);
  const stale={...valid,from:0,to:1,section:'question',revision:source.revision+1,sourceId:source.id};
  await assert.rejects(request('create',stale),/source text has changed|来源正文已改变/);
  assert.deepEqual(await request('children',{id:folder.id}),before);
  const created=await request('create',valid);
  assert.equal(created.node.parentId,folder.id);
  assert.equal(created.node.content,'Body');
  assert.equal(created.undoable,true);
  const after=await request('children',{id:folder.id});
  assert.equal(after.items.length,before.items.length);
 }finally{await connection.close();rmSync(root,{recursive:true,force:true});}
});

test('selection from a test card answer can link back without creating memory relations', {timeout:10000}, async()=>{
 const root=mkdtempSync(join(tmpdir(),'worker-answer-anchor-'));
 const connection=await startClient(root,'library');
 try{
  const request=(action,payload)=>connection.request(action,payload);
  const {node:folder}=await request('create',{kind:'folder',title:'Fixture'});
  const {node:source}=await request('create',{kind:'cloze',parentId:folder.id,content:'Question',answer:'Answer'});
  const selection={parentId:folder.id,sourceId:source.id,from:0,to:6,revision:source.revision,kind:'material'};
  const {node:answerExtract}=await request('create',{...selection,section:'answer'});
  assert.equal(answerExtract.sourceId,source.id);
  assert.equal(answerExtract.anchor.section,'answer');
  assert.equal(answerExtract.anchor.quote,'Answer');
  assert.ok((await request('anchors',{id:source.id})).some(link=>link.id===answerExtract.id&&link.anchor.section==='answer'));
  const {node:questionExtract}=await request('create',{...selection,section:'question'});
  assert.equal(questionExtract.anchor,null);
  assert.deepEqual(await request('cardRelations',{id:source.id}),[]);
 }finally{await connection.close();rmSync(root,{recursive:true,force:true});}
});

test('worker validates memory child creation and records its memory edge', {timeout:10000}, async()=>{
 const root=mkdtempSync(join(tmpdir(),'worker-memory-create-contract-'));
 const connection=await startClient(root,'library');
 try{
  await connection.ready;
  const request=(action,payload)=>connection.request(action,payload);
  const folder=(await request('create',{kind:'folder',parentId:null,title:'Fixture'})).node;
  const parent=(await request('create',{kind:'topic',parentId:folder.id,title:'Parent',content:'Parent'})).node;
  const relationsBefore=await request('cardRelations',{id:parent.id});
  for(const invalid of [
   null,{id:1,title:'Child'},{id:parent.id,title:''},{id:parent.id,title:5},
   {id:parent.id,title:'Child',kind:'folder'},{id:parent.id,title:'Child',kind:'other'},
  ])await assert.rejects(request('createMemoryChild',invalid),/Invalid request/);
  assert.deepEqual(await request('cardRelations',{id:parent.id}),relationsBefore);
  const {node:child}=await request('createMemoryChild',{id:parent.id,kind:'material',title:'Child'});
  assert.equal(child.parentId,parent.id);
  assert.equal(child.kind,'material');
  const twin=(await request('createMemoryChild',{id:parent.id,kind:'material',title:'Child'})).node;
  assert.notEqual(twin.id,child.id);
  assert.equal(twin.title,child.title);
  const relations=await request('cardRelations',{id:parent.id});
  assert.equal(relations.some(row=>row.childId===child.id&&row.kind==='memory'),true);
 }finally{await connection.close();rmSync(root,{recursive:true,force:true});}
});

test('worker validates rename requests and rejects empty or non-string names', {timeout:10000}, async()=>{
 const root=mkdtempSync(join(tmpdir(),'worker-rename-contract-'));
 const connection=await startClient(root,'library');
 try{
  await connection.ready;
  const request=(action,payload)=>connection.request(action,payload);
  const folder=(await request('create',{kind:'folder',parentId:null,title:'Before'})).node;
  for(const invalid of [null,{id:1,title:'Next'},{id:folder.id,title:''},{id:folder.id,title:5}])
   await assert.rejects(request('rename',invalid),/Invalid request/);
  assert.equal((await request('get',{id:folder.id})).title,'Before');
  assert.equal(await request('rename',{id:folder.id,title:'After'}),undefined);
  assert.equal((await request('get',{id:folder.id})).title,'After');
 }finally{await connection.close();rmSync(root,{recursive:true,force:true});}
});

test('日记按实际日复用原 ID，改名、改路径或恢复旧卡不替换当前日记', async () => {
 const root=mkdtempSync(join(tmpdir(),'worker-diary-'));
 const connection=await startClient(root,'library');
 try {
  const request=(action,payload)=>connection.request(action,payload);
  const utcDay=()=>new Date().toISOString().slice(0,10);
  const create=async(kind,title,parentId=null)=>(await request('create',{kind,title,parentId})).node;
  await assert.rejects(request('openDiary',{title:'forged'}),/Invalid request/);
  assert.equal((await request('folders')).filter(f=>f.title==='日记').length,0);
  const other=await create('folder','custom');
  const nested=await create('folder','日记',other.id);
  await create('topic',utcDay(),nested.id);
  const entries=await Promise.all(Array.from({length:6},()=>request('openDiary')));
  const first=entries[0];
  assert.equal(first.folderCreated,true);
  assert.equal(first.node.title,utcDay());
  assert.equal(first.node.kind,'topic');
  assert.equal(first.node.content,'');
  assert.equal(entries.filter(r=>r.created).length,1);
  assert.equal(new Set(entries.map(r=>r.node.id)).size,1);
  const folder=await request('get',{id:first.node.parentId});
  assert.equal(folder.title,'日记');
  assert.equal(folder.parentId,'folder:unfiled');
  await request('settingSet',{key:'diaryFolder',value:{folderId:other.id}});
  const sameTitle=await create('topic',utcDay(),other.id);
  const custom=await request('openDiary');
  assert.notEqual(custom.node.id,sameTitle.id);
  assert.match(custom.node.id,/^0001-/);
  assert.equal(custom.node.id,first.node.id);
  assert.equal(custom.node.parentId,folder.id);
  assert.equal(custom.node.title,first.node.title);
  assert.equal(custom.folderCreated,false);
  await request('rename',{id:first.node.id,title:'renamed'});
  assert.equal((await request('openDiary')).node.id,custom.node.id);
  await request('remove',{id:other.id,mode:'branch'});
  assert.equal((await request('openDiary')).node.id,first.node.id);
  await request('remove',{id:first.node.id,mode:'branch'});
  const replacement=await request('openDiary');
  assert.equal(replacement.created,true);
  assert.notEqual(replacement.node.id,first.node.id);
  assert.equal(replacement.node.parentId,folder.id);
  await request('trashRestore',{id:first.node.id});
  assert.equal((await request('openDiary')).node.id,replacement.node.id);
  await request('undoCreation',{id:replacement.node.id});
  assert.equal((await request('openDiary')).created,true);
 } finally {
  await connection.close();
  rmSync(root,{recursive:true,force:true});
 }
});
