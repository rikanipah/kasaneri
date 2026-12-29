/** 仅用两个临时资料库，通过分块通道验证覆盖前存档、失败重试和单向附件。 */
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {randomUUID,createHash}=require('node:crypto');
const {openLibraryV48,createArchive,unpackArchive,restoreSnapshot,distributeRestore,createRestoreChannel,Repository}=require('../dist/storage-test.cjs');
test('断联时各自强制同步，不能自动覆盖，重新确认后接续已发现的分叉',async t=>{
 const root=fs.mkdtempSync(join(tmpdir(),'kn-force-fork-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:4}));
 const shared=randomUUID();
 const dirs=['a','b'].map(name=>join(root,name,'library'));
 const paused=Promise.withResolvers();
 const channels=dirs.map(dir=>createRestoreChannel(()=>dir,async()=>assert.fail('未确认覆盖'),assert.fail,async id=>paused.resolve(id)));
 async function initiate(dir){
 const prior=await createArchive(dir,'force');
 await unpackArchive(dir,prior.id,async folder=>restoreSnapshot(folder,dir,async()=>{},distributeRestore(shared,undefined,true)));
 return JSON.parse(fs.readFileSync(join(dir,'recovery.json'),'utf8')).generation;
 }
 for(const dir of dirs){
 const {repository:db}=await openLibraryV48(dir,join(root,'upgrades'));
 try{db.create({kind:'folder',title:dir===dirs[0]?'一':'二'});}finally{db.close();}
 }
 const [a,b]=await Promise.all(dirs.map(initiate));
 assert.notEqual(a,b);
 await assert.rejects(channels[0].receive(shared,a,offset=>channels[1].read(shared,b,a,offset),()=>{}),/两端都发起/);
 assert.equal(await paused.promise,shared);
 for(const [index,dir] of dirs.entries()){
 assert.equal(JSON.parse(fs.readFileSync(join(dir,'recovery.json'),'utf8')).generation,[a,b][index]);
 }
 const child=require('node:child_process').spawnSync(process.execPath,['-e',`
 const {createArchive,unpackArchive,restoreSnapshot,distributeRestore}=require(process.argv[1]);
 const dir=process.argv[2],shared=process.argv[3];
 (async()=>{
 const prior=await createArchive(dir,'force');
 await unpackArchive(dir,prior.id,folder=>restoreSnapshot(folder,dir,async()=>{},distributeRestore(shared,undefined,true)));
 })().catch(e=>{console.error(e);process.exitCode=1});
 `,require.resolve('../dist/storage-test.cjs'),dirs[0],shared],{encoding:'utf8',timeout:20000});
 assert.equal(child.status,0,child.stderr);
 const next=JSON.parse(fs.readFileSync(join(dirs[0],'recovery.json'),'utf8')).generation;
 assert.equal(fs.existsSync(join(dirs[0],'recovery-forks.json')),false);
 const block=await channels[0].read(shared,next,b,0);
 assert.ok(block.bytes.length>0);
 assert.ok(block.offer.parents.includes(a)&&block.offer.parents.includes(b));
});
test('强制同步先存档，接收失败可重试，旧单文件快照和其独有附件不下发',async t=>{
 const root=fs.mkdtempSync(join(tmpdir(),'kn-force-'));
 const shared=randomUUID();
 const open=[];
 t.after(()=>{
 for(const db of open)if(db.db.isOpen)db.close();
 fs.rmSync(root,{recursive:true,force:true,maxRetries:5});
 });
 const left=join(root,'a','library'),right=join(root,'b','library');
 const locations=dir=>({trash:join(dir,'..','trash'),conflicts:join(dir,'..','sync','conflicts')});
 function inspect(path,run){
 const repo=new Repository(path);
 try{return run(repo);}finally{repo.close();}
 }
 let id,asset;
 for(const dir of [left,right]){
 const {repository:db}=await openLibraryV48(dir,join(root,'upgrade'));
 open.push(db);
 const bytes=Buffer.from(dir===left?'历史附件':'接收端独有');
 const hash=createHash('sha256').update(bytes).digest('hex');
 fs.mkdirSync(join(dir,'assets'),{recursive:true});
 fs.writeFileSync(join(dir,'assets',hash),bytes);
 db.registerAsset({id:hash,filename:'test.bin',relativePath:hash,mime:'application/octet-stream',size:bytes.length});
 const n=db.create({parentId:db.ensureDefaultFolder(),kind:'cloze',title:dir===left?'发起':'接收',content:'![[asset:'+hash+']]',answer:'答案'}).node;
 if(dir===left){
 id=n.id;asset=hash;
 db.save({id,revision:n.revision,content:'采用本机',answer:'答案'});
 assert.ok(db.fileSnapshotList().length);
 }
 db.setSetting('syncDeviceName',dir===left?'left':'right');
 db.setSetting('syncConflictRecord:test',{title:'保留在存档'});
 db.close();
 }
 const before=await createArchive(left,'force',locations(left));
 await unpackArchive(left,before.id,async folder=>{
 await restoreSnapshot(folder,left,async()=>{},distributeRestore(shared,undefined,true),locations(left),before,true);
 });
 const generation=inspect(left,db=>{
 assert.ok(db.fileSnapshotList().length);
 assert.equal(db.getSetting('syncConflictRecord:test'),null);
 return db.getSetting('localRestoreGeneration');
 });
 await unpackArchive(left,before.id,async folder=>{
 inspect(join(folder,'library'),db=>assert.equal(db.getSetting('syncConflictRecord:test').title,'保留在存档'));
 });
 const sender=createRestoreChannel(()=>left,async()=>assert.fail(),assert.fail);
 const read=offset=>sender.read(shared,generation,null,offset);
 const localTrash=join(locations(right).trash,'assets','kept.bin');
 fs.mkdirSync(join(locations(right).trash,'assets'),{recursive:true});
 fs.writeFileSync(localTrash,'本机回收站');
 let prior;
 for(const fail of [true,false]){
 const done=Promise.withResolvers();
 const channel=createRestoreChannel(()=>right,async(_,received)=>{
 assert.equal(received.offer.force,true);
 assert.equal(fs.existsSync(join(received.folder,'library','assets',asset)),false);
 await restoreSnapshot(received.folder,right,async()=>{
 if(fail)throw Error('存档失败');
 prior=await createArchive(right,'force',locations(right));
 },distributeRestore(shared,received),locations(right));
 done.resolve();
 },done.reject);
 // 无代次的非空库必须明确选择接收，确认后仍验证存档失败回滚及重试。
 await assert.rejects(channel.receive(shared,null,read,()=>{}),/无法确认本机/);
 const install=channel.receive(shared,null,read,()=>{},{adopt:true});
 if(fail) await assert.rejects(install,/存档失败/);
 else { assert.equal(await install,true); await done.promise; }
 assert.equal(fs.readFileSync(localTrash,'utf8'),'本机回收站');
 if(fail)inspect(right,db=>assert.ok(db.query("SELECT 1 FROM nodes WHERE title='接收'").get()));
 }
 inspect(right,db=>{
 assert.equal(db.getNode(id).content,'采用本机');
 assert.equal(db.getSetting('syncDeviceName'),'right');
 assert.equal(db.fileSnapshotList().length,0);
 assert.equal(db.getSetting('localRestoreGeneration'),generation);
 });
 await unpackArchive(right,prior.id,async folder=>{
 inspect(join(folder,'library'),db=>assert.ok(db.query("SELECT 1 FROM nodes WHERE title='接收'").get()));
 });
});

test('回溯前自动存档开始时已释放分发临时快照，换库仍保留原库和可校验的分发包',async t=>{
 const root=fs.mkdtempSync(join(tmpdir(),'kn-distribution-stage-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:4}));
 const dir=join(root,'library');
 const {repository:db}=await openLibraryV48(dir,join(root,'upgrade'));
 const bytes=require('node:crypto').randomBytes(512*1024);
 const hash=createHash('sha256').update(bytes).digest('hex');
 try{
  fs.mkdirSync(join(dir,'assets'),{recursive:true});
  fs.writeFileSync(join(dir,'assets',hash),bytes);
  db.registerAsset({id:hash,filename:'test.bin',relativePath:hash,mime:'application/octet-stream',size:bytes.length});
  db.create({parentId:db.ensureDefaultFolder(),kind:'cloze',title:'回溯',content:'![[asset:'+hash+']]',answer:'答案'});
 }finally{db.close();}
 fs.writeFileSync(join(dir,'personal.txt'),'保留');
 const prior=await createArchive(dir,'manual');
 const distribution=distributeRestore(randomUUID());
 let stage;
 const previous=await unpackArchive(dir,prior.id,folder=>restoreSnapshot(folder,dir,async()=>{
  const copies=fs.readdirSync(stage).filter(name=>name!=='library'&&fs.existsSync(join(stage,name,'library','assets',hash)));
  assert.deepEqual(copies,[]);
  await createArchive(dir,'restore');
 },{...distribution,async publish(prepared,...args){
  stage=require('node:path').dirname(prepared);
  await distribution.publish(prepared,...args);
 }}));
 assert.equal(fs.readFileSync(join(previous,'personal.txt'),'utf8'),'保留');
 assert.deepEqual(fs.readFileSync(join(previous,'assets',hash)),bytes);
 assert.deepEqual(fs.readFileSync(join(dir,'assets',hash)),bytes);
 const offer=JSON.parse(fs.readFileSync(join(dir,'recovery.json'),'utf8'));
 assert.equal(createHash('sha256').update(fs.readFileSync(join(dir,'recovery.zip'))).digest('hex'),offer.digest);
 assert.equal(fs.existsSync(stage),false);
});

test('连续回溯后重开旧库，离线端仍能取得旧代基线，操作前存档独立保留后续编辑',async t=>{
 const root=fs.mkdtempSync(join(tmpdir(),'kn-reopen-generation-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:4}));
 const left=join(root,'A','library'),right=join(root,'B','library'),shared=randomUUID();
 const open=async(dir,run)=>{
  const {repository:db}=await openLibraryV48(dir,join(root,'upgrades'));
  try{return run(db);}finally{db.close();}
 };
 const id=await open(left,db=>db.create({parentId:db.ensureDefaultFolder(),kind:'topic',title:'测试',content:'第一代基线'}).node.id);
 await open(right,db=>db.setSetting('syncDeviceName','离线端'));
 const baseline=await createArchive(left,'manual');
 let edited;
 const restore=()=>unpackArchive(left,baseline.id,folder=>restoreSnapshot(folder,left,async()=>{
  edited=await createArchive(left,'restore');
 },distributeRestore(shared)));
 await restore();
 const first=await open(left,db=>{
  db.save({id,revision:db.getNode(id).revision,content:'第一代后续编辑',answer:''});
  return db.getSetting('localRestoreGeneration');
 });
 const old=await restore();
 const second=await open(left,db=>db.getSetting('localRestoreGeneration'));
 assert.notEqual(first,second);
 await open(old,db=>{
  assert.equal(db.getSetting('localRestoreGeneration'),first);
  assert.equal(db.getNode(id).content,'第一代后续编辑');
 });
 const sender=dir=>createRestoreChannel(()=>dir,async()=>assert.fail(),assert.fail);
 assert.equal(await sender(left).read(shared,first,null,0),null);
 const previousSender=sender(old);
 const done=Promise.withResolvers();
 const receive=createRestoreChannel(()=>right,async(key,received)=>{
  await restoreSnapshot(received.folder,right,async()=>{await createArchive(right,'restore');},distributeRestore(key,received));
  done.resolve();
 },done.reject);
 assert.equal(await receive.receive(shared,null,offset=>previousSender.read(shared,first,null,offset),()=>{}),true);
 await done.promise;
 await open(right,db=>{
  assert.equal(db.getSetting('localRestoreGeneration'),first);
  assert.equal(db.getSetting('syncDeviceName'),'离线端');
  assert.equal(db.getNode(id).content,'第一代基线');
 });
 await unpackArchive(left,edited.id,async folder=>{
  const db=new Repository(join(folder,'library'));
  try{assert.equal(db.getNode(id).content,'第一代后续编辑');}finally{db.close();}
 });
});
