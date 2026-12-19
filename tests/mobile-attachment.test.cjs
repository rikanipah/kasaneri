const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Worker } = require('node:worker_threads');
const { createHash, randomBytes } = require('node:crypto');
const { openLibraryV48, ContentJournal, DatabaseClient, createSyncHttpServer,
  createSyncRequestVerifier, signedSyncHeaders } = require('../dist/storage-test.cjs');

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'kn-mobile-media-'));
  const libraryDir = join(root, 'library');
  const {repository: db} = await openLibraryV48(libraryDir, join(root, 'backup'), Date.now());
  const node = db.create({kind:'topic', title:'素材', content:'原文', parentId:db.ensureDefaultFolder()}).node.id;
  const parent = new ContentJournal(db).captureDirty().find(v => v.nodeId === node).id;
  db.close();
  let client;
  async function restart() {
    if (client) await client.close();
    client = new DatabaseClient(new Worker(join(__dirname,'../dist/worker.cjs'), {
      workerData:{libraryDir,contentSync:true,expectedSchema:48}
    }),()=>{});
    await client.ready;
  }
  await restart();
  const call = (action,payload) => client.request(action,payload);
  const verify = createSyncRequestVerifier(':memory:');
  const secret = 'synthetic-attachment';
  const errors = [];
  const server = createSyncHttpServer({
    contentSync:true,requirePriorityScale:true,passphrase:()=>secret,verify,
    waitForDatabase:async()=>{},getVersion:()=>'test',deviceId:'desktop',
    onError:e=>errors.push(String(e)),call
  });
  t.after(async()=>{
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    await client.close();
    verify.close();
    rmSync(root,{recursive:true,force:true});
    assert.deepEqual(errors,[]);
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const base = 'http://127.0.0.1:'+server.address().port;
  async function post(data,path='/sync/content/mobile-attachment') {
    const body=JSON.stringify({version:'test',priorityScale:'ascending-v1',node,parent,...data});
    const res=await fetch(base+path,{method:'POST',body,headers:signedSyncHeaders(secret,'POST',path,body)});
    return res.ok ? res.json() : res.status;
  }
  return {post, restart, base, call, node, parent, live:()=>call('get',{id:node})};
}

test('手机新增附件先校验原件，再提交正文，重启后续传且旧父版本不能覆盖新编辑',async t=>{
  const f=await fixture(t);
  const bytes=randomBytes(310000);
  const id=createHash('sha256').update(bytes).digest('hex');
  const probe=()=>f.post({step:'probe',id});
  const write=offset=>f.post({step:'write',id,chunk:{filename:id+'.bin',mime:'application/octet-stream',
    size:bytes.length,offset,data:bytes.subarray(offset,offset+262144).toString('base64')}});
  const content='原文 ![[asset:'+id+'|ir-name=sample.bin]]';
  const commit={step:'commit',content,answer:''};
  assert.equal(await f.post({...commit,version:'other'}),412);
  assert.deepEqual(await probe(),{done:false,nextOffset:0});
  assert.equal(await f.post(commit),400);
  assert.deepEqual(await write(0),{done:false,nextOffset:262144});
  assert.equal(await f.post(commit),400);
  assert.equal((await f.live()).content,'原文');
  await f.restart();
  assert.deepEqual(await probe(),{done:false,nextOffset:262144});
  assert.deepEqual(await write(262144),{done:true,nextOffset:bytes.length});
  assert.deepEqual(await probe(),{done:true,nextOffset:bytes.length});
  assert.equal(await f.post({...commit,content:'asset:bad'}),400);
  const saved=await f.post(commit);
  assert.match(saved.id,/^[a-f0-9]{64}$/);
  assert.equal((await f.live()).content,content);
  assert.equal(await f.post({...commit,content:content+'冲突'}),400);
  assert.equal(await f.post({...commit,parent:saved.id,content:'删引用'}),400);
  assert.equal((await f.live()).content,content);
});

test('缓存许可只返回可回填且未引用的文件，版本不符和非法摘要拒绝',async t=>{
 const f=await fixture(t);
 const bytes=randomBytes(300);
 const id=createHash('sha256').update(bytes).digest('hex');
 const check=(extra={})=>f.post({ids:[id],challenge:require('node:crypto').randomUUID(),...extra},'/sync/content/asset');
 assert.equal(await check({version:'other'}),412);
 assert.equal(await check({ids:['bad']}),400);
 assert.deepEqual((await check()).unused,[]);
 assert.equal((await f.post({step:'write',id,chunk:{filename:id+'.bin',mime:'application/octet-stream',size:bytes.length,offset:0,data:bytes.toString('base64')}})).done,true);
 const reply=await check();
 assert.deepEqual(reply.unused,[id]);
 assert.match(reply.proof,/^[a-f0-9]{64}$/);
 await f.post({step:'commit',content:'原文',answer:'![[asset:'+id+']]'});
 assert.deepEqual((await check()).unused,[]);
});
test('多卡解除后继续保护回收站、恢复快照和未应用的对端分叉，缺失关联行仍复查正文',async t=>{
 const root=mkdtempSync(join(tmpdir(),'kn-cache-refs-'));
 const open=async key=>(await openLibraryV48(join(root,key),join(root,key+'backup'),Date.now())).repository;
 const a=await open('one'),b=await open('two');
 t.after(()=>{a.close();b.close();rmSync(root,{recursive:true,force:true})});
 const bytes=randomBytes(9),id=createHash('sha256').update(bytes).digest('hex');
 const text='![[asset:'+id+']]';
 const deck={id:'10',parentId:null,sourceId:null,kind:'folder',title:'目录',content:'',answer:'',anchor:null,position:1,priority:null};
 const card={...deck,id:'11',parentId:'10',kind:'cloze',title:'题',content:'旧正文',answer:'旧答案'};
 const save=(db,key,answer)=>db.save({id:key,revision:db.getNode(key).revision,content:'正文',answer});
 const free=()=>a.cacheCandidates([id]);
 for(const db of [a,b]){
  db.importData([deck,card,{...card,id:'12'}],'cache-test');
  require('node:fs').mkdirSync(join(db.dataDir,'assets'),{recursive:true});
  require('node:fs').writeFileSync(join(db.dataDir,'assets',id),bytes);
  db.registerAsset({id,filename:'a.bin',mime:'application/octet-stream',size:bytes.length,relativePath:id});
 }
 const left=new ContentJournal(a),right=new ContentJournal(b);
 left.captureDirty();right.captureDirty();
 assert.deepEqual(free(),[id]);
 save(a,'11',text);save(a,'12',text);save(a,'11','已解除');
 a.query('DELETE FROM local_file_snapshots').run();
 assert.deepEqual(free(),[]);
 a.remove('12');assert.deepEqual(free(),[]);
 a.trashRestore('12');
 a.query('DELETE FROM node_assets WHERE asset_id=?').run(id);
 assert.deepEqual(free(),[]);
 save(a,'12','已解除');
 assert.deepEqual(free(),[]);
 a.query('DELETE FROM local_file_snapshots').run();
 assert.deepEqual(free(),[id]);
 left.captureDirty();save(b,'11',text);left.receive(right.captureDirty());
 assert.notEqual(left.apply('11').status,'applied');
 assert.ok(left.listConflicts().length);
 assert.deepEqual(free(),[]);
});
