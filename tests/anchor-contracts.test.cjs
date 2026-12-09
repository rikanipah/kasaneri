const assert=require('node:assert/strict');
const {test}=require('node:test');
const {Worker}=require('node:worker_threads');
const {mkdtempSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join,resolve}=require('node:path');
const {once}=require('node:events');
const {DatabaseClient,Repository,createSyncHttpServer,createSyncRequestVerifier,syncPeerPost,pullContentVersions}=require('../dist/storage-test.cjs');

test('worker validates anchor writes without silently replacing invalid sections, ranges or versions', {timeout:10000}, async()=>{
 const root=mkdtempSync(join(tmpdir(),'worker-anchor-contract-'));
 const client=new DatabaseClient(new Worker(resolve('dist/worker.cjs'),{
  workerData:{libraryDir:join(root,'library'),trashDir:join(root,'trash'),locale:'en'},
 }),()=>{});
 try{
  await client.ready;
  const request=(action,payload)=>client.request(action,payload);
  const create=async data=>(await request('create',data)).node;
  const folder=await create({kind:'folder',title:'Fixture'});
  const source=await create({kind:'cloze',parentId:folder.id,title:'Source',content:'Quote',answer:'Answer'});
  const child=await create({kind:'material',parentId:source.id,title:'Child',content:'Quote'});
  const target=await create({kind:'material',parentId:folder.id,title:'Target',content:'Target'});
  const get=id=>request('get',{id});
  const anchors=id=>request('anchors',{id});

  const validAnchor={id:child.id,from:0,to:5,sourceId:source.id,sourceRevision:source.revision,section:'question'};
  for(const invalid of [
   null,{...validAnchor,id:1},{...validAnchor,from:'0'},{...validAnchor,to:-1},{...validAnchor,to:0},
   {...validAnchor,section:'typo'},{...validAnchor,directoryScope:'typo'},
   {...validAnchor,directoryScope:'child',sourceId:undefined},{...validAnchor,sourceRevision:null},
  ])await assert.rejects(request('setAnchor',invalid),/Invalid request/);
  assert.equal((await get(child.id)).anchor,null);
  assert.deepEqual(await anchors(source.id),[]);

  const set=await request('setAnchor',validAnchor);
  assert.deepEqual(set,{quote:'Quote',start:0});
  assert.equal((await get(child.id)).anchor.quote,'Quote');
  await assert.rejects(request('setAnchor',{...validAnchor,from:source.content.length,to:source.content.length+1}),/anchor range is empty|锚点区间为空/);
  assert.equal((await get(child.id)).anchor.quote,'Quote');

  const validDirected={sourceId:source.id,targetId:target.id,from:0,to:5,section:'question',revision:source.revision};
  for(const invalid of [
   null,{...validDirected,sourceId:1},{...validDirected,targetId:''},{...validDirected,from:'0'},
   {...validDirected,to:-1},{...validDirected,to:0},{...validDirected,section:'typo'},{...validDirected,revision:null},
  ])await assert.rejects(request('setDirectedHighlight',invalid),/Invalid request/);
  assert.deepEqual((await anchors(source.id)).filter(entry=>entry.id===target.id),[]);
  const directed=await request('setDirectedHighlight',validDirected);
  assert.deepEqual(directed,{quote:'Quote',start:0});
  assert.equal((await anchors(source.id)).some(entry=>entry.id===target.id),true);
  await assert.rejects(request('setDirectedHighlight',{...validDirected,from:source.content.length,to:source.content.length+1}),/anchor range is empty|锚点区间为空/);
  assert.equal((await anchors(source.id)).some(entry=>entry.id===target.id),true);

  for(const invalid of [null,{id:1},{id:child.id,sourceId:0},{id:target.id,sourceId:null}])
   await assert.rejects(request('removeHighlight',invalid),/Invalid request/);
  assert.equal((await get(child.id)).anchor.quote,'Quote');
  assert.equal((await anchors(source.id)).some(entry=>entry.id===target.id),true);
  assert.equal(await request('removeHighlight',{id:child.id}),true);
  assert.equal(await request('removeHighlight',{id:target.id,sourceId:source.id}),true);
  assert.equal((await get(child.id)).anchor,null);
  assert.deepEqual(await anchors(source.id),[]);
 }finally{await client.close();rmSync(root,{recursive:true,force:true});}
});

test('signed content sync carries an anchor write to the receiving worker', {timeout:15000}, async()=>{
 const {mkdirSync}=require('node:fs');
 const root=mkdtempSync(join(tmpdir(),'anchor-content-sync-'));
 const localDir=join(root,'local'),remoteDir=join(root,'remote');
 const deck={id:'10',parentId:null,sourceId:null,kind:'folder',title:'Fixture',content:'',answer:'',anchor:null,position:0};
 const source={id:'20',parentId:'10',sourceId:null,kind:'cloze',title:'Source',content:'Quote',answer:'Answer',anchor:null,position:1};
 const child={id:'30',parentId:'20',sourceId:'20',kind:'material',title:'Child',content:'Quote',answer:'',anchor:null,position:1};
 for(const dir of [localDir,remoteDir]){
  const db=new Repository(dir);
  try{db.importData([deck,source,child],'anchor-sync-fixture');}finally{db.close();}
 }
 const startWorker=async libraryDir=>{
  const worker=new Worker(resolve('dist/worker.cjs'),{workerData:{libraryDir,contentSync:true}});
  const [message]=await once(worker,'message');
  if(!message.ready)throw Error(message.fatal);
  let sequence=0; const pending=new Map();
  worker.on('message',({id,result,error})=>{
   const pendingRequest=pending.get(id); if(!pendingRequest)return;
   pending.delete(id); error?pendingRequest.reject(Error(error)):pendingRequest.resolve(result);
  });
  return {worker,call:(action,payload)=>new Promise((resolve,reject)=>{
   const id=++sequence; pending.set(id,{resolve,reject});
   worker.postMessage({id,action,payload});
  })};
 };
 const local=await startWorker(localDir),remote=await startWorker(remoteDir);
 let server;
 try{
  await local.call('syncContentList',{after:null});
  await remote.call('syncContentList',{after:null});
  const remoteSource=await remote.call('get',{id:'20'});
  const changed=await remote.call('setAnchor',{id:'30',from:0,to:5,sourceId:'20',sourceRevision:remoteSource.revision,section:'question'});
  assert.deepEqual(changed,{quote:'Quote',start:0});
  server=createSyncHttpServer({contentSync:true,passphrase:()=>'anchor-sync',verify:createSyncRequestVerifier(':memory:'),
   waitForDatabase:async()=>{},call:remote.call,getVersion:()=>'test',
   getBuild:()=>({commit:'a'.repeat(40),digest:'b'.repeat(64),schema:31}),deviceId:'remote',
   async promoteLegacyDecisions(){},async writeConflicts(){},onError(error){throw error;}});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const post=syncPeerPost('127.0.0.1:'+server.address().port,'anchor-sync');
  const report=await pullContentVersions(post,local.call,false,'local','local');
  assert.equal(report.conflicts,0);
  assert.equal((await local.call('get',{id:'30'})).anchor.quote,'Quote');
 }finally{
  if(server)await new Promise(resolve=>server.close(resolve));
  await local.worker.terminate(); await remote.worker.terminate();
  rmSync(root,{recursive:true,force:true});
 }
});
