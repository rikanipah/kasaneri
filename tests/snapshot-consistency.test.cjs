/** 用独立临时库验证快照读视图、附件和恢复前拒绝不完整资料库。 */
const {test} = require('node:test');
const assert = require('node:assert/strict');
const { createHash }=require('node:crypto');
const fs=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const sqlite=require('node:sqlite');
const {Repository,StudyService,removeExportedNodes,writeSnapshot,validateSnapshot,restoreSnapshot}=require('../dist/storage-test.cjs');

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');

function fixture(t){
 const root=fs.mkdtempSync(join(tmpdir(),'kasaneri-snapshot-consistency-'));
 const live=join(root,'library'),out=join(root,'out'),history=join(live,'history.sqlite');
 const db=new Repository(live);
 t.after(()=>{
   if(db.db.isOpen)db.close();
   fs.rmSync(root,{recursive:true,force:true,maxRetries:3});
 });
 const folder=db.create({kind:'folder',title:'Fixture'}).node;
 return {db,root,live,out,history,folder};
}
function addAsset(db,bytes,id=hash(bytes)){
 const relativePath='bin/'+id+'.bin';
 const file=join(db.dataDir,'assets',relativePath);
 fs.mkdirSync(join(db.dataDir,'assets','bin'),{recursive:true});
 fs.writeFileSync(file,bytes);
 db.registerAsset({id,filename:'a.bin',mime:'application/octet-stream',size:bytes.length,relativePath});
 return {relativePath,file,id};
}
function betweenCopies(t,action){
 const copy=sqlite.backup;
 let ran=false;
 t.mock.method(sqlite,'backup',async (...args)=>{
   const result=await copy(...args);
   if(!ran){
     ran=true;
     action();
   }
   return result;
 });
 return ()=>assert.equal(ran,true,'expected a concurrent operation during backup');
}
async function studyCard(db,folder){
 const service=await StudyService.create(db);
 const card=db.create({kind:'cloze',parentId:folder.id,title:'Grade'}).node;
 db.save({id:card.id,revision:0,content:'Q',answer:'A'});
 service.register(card.id);service.setEnabled(card.id,true);
 const p=service.start(folder.id,'cards');
 const grade=()=>service.grade({sessionId:p.sessionId,token:p.item.token,revision:p.item.revision,rating:3});
 return {service,card,grade};
}

for (const action of ['grade','undo'])test('snapshot retains one consistent point across concurrent '+action,async t=>{
 const {db,live,out,folder}=fixture(t);
 const {grade,service,card}=await studyCard(db,folder);
 if(action==='undo')grade();
 const current=()=>db.query('SELECT state,due_at,revision FROM review_cards WHERE node_id=?').get(card.id);
 const operations=repo=>repo.query('SELECT event_id,node_id,kind,undone_at FROM hist.study_operations ORDER BY event_id').all();
 const expected=current(),expectedOps=operations(db);
 const didRun=betweenCopies(t,()=>action==='grade'?grade():service.undo());
 const snapshot=await writeSnapshot(live,out);
 didRun();
 assert.notDeepEqual(current(),expected);
 assert.notDeepEqual(operations(db),expectedOps);
 const local=await validateSnapshot(snapshot);
 const copy=new Repository(local);
 try {
  assert.deepEqual(copy.query('SELECT state,due_at,revision FROM review_cards WHERE node_id=?').get(card.id),expected);
  const log=copy.query('SELECT event_id,undone_at FROM hist.review_log').all();
  assert.equal(log.length,action==='grade'?0:1);
  if(log.length)assert.equal(log[0].undone_at,null);
  assert.deepEqual(operations(copy),expectedOps);
 }finally{copy.close();}
});

test('split library refuses a missing, empty or structurally incomplete history before opening',async t=>{
 const {db,live,out,history,root}=fixture(t);
 db.close();
 const saved=join(root,'saved.sqlite');
 fs.renameSync(history,saved);
 assert.throws(()=>new Repository(live),/历史日志库/);
 assert.equal(fs.existsSync(history),false,'opening must not replace lost history with an empty file');
 await assert.rejects(writeSnapshot(live,out),/历史日志库/);
 assert.equal(fs.existsSync(history),false);
 new sqlite.DatabaseSync(history).close();
 assert.throws(()=>new Repository(live),/完整性校验/);
 await assert.rejects(writeSnapshot(live,out),/完整性校验/);
 fs.copyFileSync(saved,history);
 const h=new sqlite.DatabaseSync(history);
 h.exec('DROP TABLE reading_log;CREATE TABLE reading_log(event_id TEXT PRIMARY KEY)');
 h.close();
 assert.throws(()=>new Repository(live),/完整性校验/);
 await assert.rejects(writeSnapshot(live,out),/完整性校验/);
 assert.deepEqual(fs.readdirSync(out),[]);
});

test('matching database digests do not excuse missing tables or dangling history during restore', async t=>{
 const {db,live,out,folder}=fixture(t);
 const {grade}=await studyCard(db,folder);
 grade();
 for(const statement of ["UPDATE review_log SET node_id='unknown'",'DROP TABLE reading_log']){
  const snap=await writeSnapshot(live,out);
  const history=join(snap,'library','history.sqlite');
  const h=new sqlite.DatabaseSync(history);
  h.exec(statement);h.close();
  const file=join(snap,'manifest.json');
  const manifest=JSON.parse(fs.readFileSync(file));
  manifest.historySha256=hash(fs.readFileSync(history));
  fs.writeFileSync(file,JSON.stringify(manifest));
  let closed=false;
  await assert.rejects(restoreSnapshot(snap,live,async()=>{closed=true;}),/完整性校验/);
  assert.equal(closed,false);
  assert.equal(db.getNode(folder.id).title,'Fixture');
 }
});

test('registered assets require the expected size and bytes before publication and before replacement',async t=>{
 const {db,live,out}=fixture(t);
 const {relativePath,file}=addAsset(db,Buffer.from('ABCD'));
 const snap=await writeSnapshot(live,out);
 assert.equal(await validateSnapshot(snap),join(snap,'library'));
 fs.writeFileSync(join(snap,'library','assets',relativePath),'DCBA');
 let closed=false;
 await assert.rejects(restoreSnapshot(snap,live,async()=>{closed=true;}),/附件/);
 assert.equal(closed,false);
 fs.writeFileSync(file,'DCBA');
 await assert.rejects(writeSnapshot(live,out),/附件/);
 fs.unlinkSync(file);
 await assert.rejects(writeSnapshot(live,out));
 assert.equal(fs.readdirSync(out).length,1);
});

test('legacy asset IDs are covered by the new digest without requiring it on older valid backups',async t=>{
 const {db,live,out}=fixture(t);
 const {relativePath}=addAsset(db,Buffer.from('ABCD'),'legacy_id');
 const snap=await writeSnapshot(live,out);
 const path=join(snap,'manifest.json');
 const manifest=JSON.parse(fs.readFileSync(path));
 const {assetsSha256,...legacy}=manifest;
 assert.equal(assetsSha256.length,64);
 fs.writeFileSync(path,JSON.stringify(legacy));
 await validateSnapshot(snap);
 fs.writeFileSync(path,JSON.stringify(manifest));
 fs.writeFileSync(join(snap,'library','assets',relativePath),'xxxx');
 await assert.rejects(validateSnapshot(snap),/附件/);
});

test('interrupted backup leaves no published or staged snapshot and releases its reader',async t=>{
 const {db,live,out,folder}=fixture(t);
 const didRun=betweenCopies(t,()=>{throw Error('interrupted fixture');});
 await assert.rejects(writeSnapshot(live,out),/interrupted fixture/);
 didRun();
 assert.deepEqual(fs.readdirSync(out),[]);
 db.rename(folder.id,'Still writable');
 assert.equal(db.query('PRAGMA wal_checkpoint(TRUNCATE)').get().busy,0);
});

test('pre-split history remains restorable and migrates on reopen',async t=>{
 const {db,live,out,folder,history,root}=fixture(t);
 const {grade,card}=await studyCard(db,folder);
 grade();
 const tables=['review_log','reading_log','study_operations','anki_review_log','review_log_node_rollup','review_log_global_rollup'];
 for(const name of tables)db.db.exec(`CREATE TABLE main.${name} AS SELECT * FROM hist.${name}`);
 db.db.exec('PRAGMA user_version=44');
 db.close();
 await assert.rejects(writeSnapshot(live,out),/完整性校验/);
 fs.unlinkSync(history);
 const snap=await writeSnapshot(live,out);
 assert.equal(fs.existsSync(join(snap,'library','history.sqlite')),false);
 await validateSnapshot(snap);
 const incomplete=join(root,'incomplete');
 fs.cpSync(snap,incomplete,{recursive:true});
 const damaged=join(incomplete,'library','library.sqlite');
 const edit=new sqlite.DatabaseSync(damaged);
 try{edit.exec('DROP TABLE creation_undo');}finally{edit.close();}
 const meta=join(incomplete,'manifest.json');
 fs.writeFileSync(meta,JSON.stringify({...JSON.parse(fs.readFileSync(meta)),librarySha256:hash(fs.readFileSync(damaged))}));
 let closed=false;
 await assert.rejects(restoreSnapshot(incomplete,live,async()=>{closed=true;}));
 assert.equal(closed,false);
 await restoreSnapshot(snap,live,async()=>{});
 const next=new Repository(live);
 try {
   assert.equal(next.info().schemaVersion,47);
   assert.equal(next.query('SELECT node_id FROM hist.review_log').get().node_id,card.id);
   next.db.exec("CREATE VIRTUAL TABLE main.nodes_substrings USING fts5(title, content, answer, id); PRAGMA user_version=45");
 }finally{next.close();}
 const split=await writeSnapshot(live,out);
 await restoreSnapshot(split,live,async()=>{});
 const upgraded=new Repository(live);
 try {
   assert.equal(upgraded.info().schemaVersion,47);
   assert.equal(upgraded.query('SELECT node_id FROM hist.review_log').get().node_id,card.id);
 }finally{upgraded.close();}
});

test('an interrupted history split with two nonempty copies is not silently overwritten',async t=>{
 const {db,folder,live}=fixture(t);
 const {grade}=await studyCard(db,folder);
 grade();
 db.db.exec("CREATE TABLE main.review_log AS SELECT * FROM hist.review_log; UPDATE main.review_log SET rating=1; PRAGMA user_version=44");
 db.close();
 assert.throws(()=>new Repository(live),/完整性校验/);
 const verify=new sqlite.DatabaseSync(join(live,'library.sqlite'),{readOnly:true});
 try {
   verify.prepare('ATTACH DATABASE ? AS hist').run(join(live,'history.sqlite'));
   assert.equal(verify.prepare('SELECT rating FROM main.review_log').get().rating,1);
   assert.equal(verify.prepare('SELECT rating FROM hist.review_log').get().rating,3);
   assert.equal(verify.prepare('PRAGMA user_version').get().user_version,44);
 }finally{verify.close();}
});

test('asset added during database copy cannot enter an older snapshot',async t=>{
 const {db,live,out}=fixture(t);
 const first=addAsset(db,Buffer.from('before'));
 let later;
 const ran=betweenCopies(t,()=>{later=addAsset(db,Buffer.from('after'));});
 const snap=await writeSnapshot(live,out);
 ran();
 const library=await validateSnapshot(snap);
 assert.ok(fs.existsSync(join(library,'assets',first.relativePath)));
 assert.equal(fs.existsSync(join(library,'assets',later.relativePath)),false);
 assert.ok(fs.existsSync(later.file));
});

test('an invalid upgrade is rejected on the staged copy before closing the active library',async t=>{
 const {db,live,out,folder}=fixture(t);
 const snap=await writeSnapshot(live,out);
 const main=join(snap,'library','library.sqlite');
 const old=new sqlite.DatabaseSync(main);
 try{old.exec("PRAGMA user_version=1; DROP TABLE creation_undo");}finally{old.close();}
 fs.unlinkSync(join(snap,'library','history.sqlite'));
 const manifest=join(snap,'manifest.json');
 fs.writeFileSync(manifest,JSON.stringify({app:'kasaneri',schemaVersion:1,librarySha256:hash(fs.readFileSync(main))}));
 let closed=false;
 await assert.rejects(restoreSnapshot(snap,live,async()=>{closed=true;}));
 assert.equal(closed,false);
 assert.equal(db.getNode(folder.id).title,'Fixture');
 assert.equal(hash(fs.readFileSync(main)),JSON.parse(fs.readFileSync(manifest)).librarySha256);
});

test('a standalone snapshot rejects an extra live WAL and keeps the existing library open',async t=>{
 const {live,out}=fixture(t);
 const snap=await writeSnapshot(live,out);
 const copy=new sqlite.DatabaseSync(join(snap,'library','library.sqlite'));
 try{
   copy.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; UPDATE nodes SET title='later'");
   const path=join(snap,'manifest.json');
   const manifest=JSON.parse(fs.readFileSync(path));
   manifest.librarySha256=hash(fs.readFileSync(join(snap,'library','library.sqlite')));
   fs.writeFileSync(path,JSON.stringify(manifest));
   let closed=false;
   await assert.rejects(restoreSnapshot(snap,live,async()=>{closed=true;}),/完整性校验/);
   assert.equal(closed,false);
 }finally{copy.close();}
});

test('a commit between opening the two read views forces a fresh coherent pin',async t=>{
 const {db,live,out,folder}=fixture(t);
 const {grade,card}=await studyCard(db,folder);
 const prepare=sqlite.DatabaseSync.prototype.prepare;
 let pins=0;
 t.mock.method(sqlite.DatabaseSync.prototype,'prepare',function(sql,...args){
   const statement=prepare.call(this,sql,...args);
   if(sql==='SELECT name FROM hist.sqlite_schema LIMIT 1'){
     const get=statement.get.bind(statement);
     t.mock.method(statement,'get',(...values)=>{
       if(++pins===1)grade();
       return get(...values);
     });
   }
   return statement;
 });
 const snapshot=await writeSnapshot(live,out);
 assert.ok(pins>=2,'must retry the changed read window');
 const copy=new Repository(await validateSnapshot(snapshot));
 try{
  assert.equal(copy.query('SELECT node_id FROM hist.review_log').get().node_id,card.id);
  const sql='SELECT state,due_at,revision FROM review_cards WHERE node_id=?';
  assert.deepEqual(copy.query(sql).get(card.id),db.query(sql).get(card.id));
 }finally{copy.close();}
});

test('an interrupted split cannot leave shadow log tables or silently replace a missing main database',async t=>{
 const {db,live,root,out}=fixture(t);
 db.db.exec('CREATE TABLE main.review_log AS SELECT * FROM hist.review_log');
 db.close();
 assert.throws(()=>new Repository(live),/完整性校验/);
 await assert.rejects(writeSnapshot(live,out),/完整性校验/);
 const main=join(live,'library.sqlite');
 fs.renameSync(main,join(root,'retained.sqlite'));
 assert.throws(()=>new Repository(live),/完整性校验/);
 assert.equal(fs.existsSync(main),false);
 fs.writeFileSync(main,Buffer.alloc(0));
 assert.throws(()=>new Repository(live),/完整性校验/);
 assert.equal(fs.statSync(main).size,0);
});

test('an unresolved asset reference cannot produce a successful backup',async t=>{
 const {db,folder,live,out}=fixture(t);
 const card=db.create({parentId:folder.id,kind:'topic',title:'attachment'}).node;
 db.query("INSERT INTO node_assets(node_id,asset_id) VALUES(?,?)").run(card.id,'missing-file');
 await assert.rejects(writeSnapshot(live,out),/完整性校验/);
 assert.deepEqual(fs.readdirSync(out),[]);
});

function cleanupFixture(db,folder,name) {
 const bytes=Buffer.from('cleanup:'+name);
 const id=hash(bytes),relativePath=id.slice(0,2)+'/'+id+'.png';
 const file=join(db.dataDir,'assets',relativePath);
 fs.mkdirSync(join(db.dataDir,'assets',id.slice(0,2)),{recursive:true});
 fs.writeFileSync(file,bytes);
 const record={id,relativePath,mime:'image/png',size:bytes.length,filename:name+'.png'};
 db.registerAsset(record);
 const content='![[asset:'+id+']]';
 const card=db.create({kind:'cloze',parentId:folder.id,title:'Retire '+name,content}).node.id;
 return {id,relativePath,file,bytes,record,card,content};
}
function legacyPending(root,live) {
 // A pre-normalization backup consists of closed, checkpointed copies carrying the old cleanup ledger.
 const backup=join(root,'legacy'),dir=join(backup,'library');
 fs.mkdirSync(dir,{recursive:true});
 for (const file of ['library.sqlite','history.sqlite']) fs.copyFileSync(join(live,file),join(dir,file));
 fs.cpSync(join(live,'assets'),join(dir,'assets'),{recursive:true});
 fs.writeFileSync(join(backup,'manifest.json'),JSON.stringify({
   app:'kasaneri',librarySha256:hash(fs.readFileSync(join(dir,'library.sqlite'))),
   historySha256:hash(fs.readFileSync(join(dir,'history.sqlite'))),
 }));
 return backup;
}
function cleanupCount(dir) {
 const db=new sqlite.DatabaseSync(join(dir,'library.sqlite'),{readOnly:true});
 try{return db.prepare("SELECT count(*) AS n FROM settings WHERE key GLOB 'assetCleanup:*'").get().n;}
 finally{db.close();}
}
async function roundTrip(root,backup,name,verify) {
 const dir=join(root,name,'library');
 const old=new Repository(dir);
 try{await restoreSnapshot(backup,dir,async()=>old.close());}
 finally{if(old.db.isOpen)old.close();}
 assert.equal(cleanupCount(dir),0,'no cleanup job must be inherited by the new library');
 const restored=new Repository(dir);
 try{
  verify(restored);
  const next=await writeSnapshot(dir,join(root,'reexport'));
  const copy=new Repository(await validateSnapshot(next));
  try{verify(copy);}finally{copy.close();}
 }finally{restored.close();}
}

test('cleanup keeps a newer file even when its path and size match the retired asset',t=>{
 const {db,folder}=fixture(t);
 const newer=cleanupFixture(db,folder,'replacement');
 const modified=new Date(Date.now()+60000);
 fs.utimesSync(newer.file,modified,modified);
 removeExportedNodes(db,[newer.card],[]);
 assert.ok(!db.getAsset(newer.id));
 assert.deepEqual(fs.readFileSync(newer.file),newer.bytes);
 const job=JSON.parse(db.query('SELECT value FROM settings WHERE key=?').get('assetCleanup:'+newer.id).value);
 assert.equal(job.retired,1);
 assert.ok(fs.statSync(newer.file).mtimeMs>job.created);
});

test('a lost physical-unlink acknowledgement cannot resurrect a missing asset in old or new restores',async t=>{
 const {db,folder,live,root,out}=fixture(t);
 const gone=cleanupFixture(db,folder,'gone');
 // Make the file older than the cleanup job even when filesystem and JS clocks differ.
 const original=new Date(Date.now()-60000);
 fs.utimesSync(gone.file,original,original);
 db.db.exec("CREATE TRIGGER block_ack BEFORE DELETE ON settings WHEN OLD.key GLOB 'assetCleanup:*' BEGIN SELECT RAISE(ABORT,'retry ack'); END");
 const logged=t.mock.method(console,'error',()=>{});
 removeExportedNodes(db,[gone.card],[]);
 assert.equal(logged.mock.callCount(),1);
 assert.match(String(logged.mock.calls[0].arguments[1]),/retry ack/);
 db.db.exec('DROP TRIGGER block_ack');
 assert.equal(fs.existsSync(gone.file),false);
 assert.ok(!db.getAsset(gone.id));
 db.close();
 const old=legacyPending(root,live),fresh=await writeSnapshot(live,out);
 const check=copy=>{
   assert.ok(!copy.getAsset(gone.id));
   assert.equal(fs.existsSync(join(copy.dataDir,'assets',gone.relativePath)),false);
 };
 for (const [i,snap] of [old,fresh].entries()) {
   await validateSnapshot(snap);
   await roundTrip(root,snap,'restore-'+i,check);
 }
 assert.equal(cleanupCount(join(fresh,'library')),0);
 assert.equal(cleanupCount(join(old,'library')),1);
 assert.equal(cleanupCount(live),1);
});

test('restoring a deferred cleanup preserves newly referenced bytes and a newer registration, without adopting the old jobs',async t=>{
 const {db,folder,live,root,out}=fixture(t);
 const ref=cleanupFixture(db,folder,'referenced'),newer=cleanupFixture(db,folder,'newer');
 db.transaction(()=>removeExportedNodes(db,[ref.card,newer.card],[]));
 assert.ok(!db.getAsset(ref.id));
 const peer=db.create({kind:'cloze',parentId:folder.id,title:'Keep',content:ref.content}).node.id;
 db.registerAsset({...newer.record,filename:'New name'});
 db.close();
 const old=legacyPending(root,live),fresh=await writeSnapshot(live,out);
 for(const [i,snap] of [old,fresh].entries()){
  await validateSnapshot(snap);
  await roundTrip(root,snap,'restored-'+i,copy=>{
   assert.ok(copy.getNode(peer).content.includes(ref.id));
   assert.equal(copy.getAsset(newer.id).filename,'New name');
   for(const item of [ref,newer]){
    assert.ok(copy.getAsset(item.id));
    assert.deepEqual(fs.readFileSync(join(copy.dataDir,'assets',item.relativePath)),item.bytes);
   }
  });
 }
 assert.equal(cleanupCount(join(fresh,'library')),0);
 assert.equal(cleanupCount(join(old,'library')),2);
 assert.equal(cleanupCount(live),2);
 for(const item of [ref,newer])assert.deepEqual(fs.readFileSync(item.file),item.bytes);
});

test('a cleanup record never excuses a corrupted, missing or unindexed but still referenced attachment',async t=>{
 for (const indexed of [true,false]) {
  const {db,folder,live,root,out}=fixture(t);
  const ref=cleanupFixture(db,folder,'keep');
  db.transaction(()=>removeExportedNodes(db,[ref.card],[]));
  const peer=db.create({kind:'cloze',parentId:folder.id,title:'Keep',content:ref.content}).node.id;
  if(!indexed)db.query('DELETE FROM node_assets WHERE node_id=?').run(peer);
  db.close();
  const old=legacyPending(root,live);
  const before=join(old,'library','assets',ref.relativePath);
  for(const gone of [false,true]){
   for(const file of [before,ref.file]){
    if(gone)fs.unlinkSync(file);
    else fs.writeFileSync(file,Buffer.alloc(ref.bytes.length,0));
   }
   await assert.rejects(writeSnapshot(live,out));
   await assert.rejects(validateSnapshot(old));
   let closed=false;
   await assert.rejects(restoreSnapshot(old,live,async()=>{closed=true;}));
   assert.equal(closed,false);
   assert.deepEqual(fs.readdirSync(out),[]);
   assert.equal(cleanupCount(live),1);
  }
 }
});

test('08-03 整库恢复缺历史或损坏附件时拒绝替换且保留活库，解除故障后重试成功',async t=>{
 const {db,folder,live,root,out}=fixture(t);
 const bytes=Buffer.from('0803-snapshot-asset-payload');
 const asset=addAsset(db,bytes);
 const {grade,card}=await studyCard(db,folder);
 grade();
 const snap=await writeSnapshot(live,out);
 const liveTitleBefore=db.getNode(folder.id).title;

 // 1) 缺失 history.sqlite：拒绝替换且不关闭活库
 const snapHist=join(snap,'library','history.sqlite');
 const histBackup=join(root,'hist-backup.sqlite');
 fs.renameSync(snapHist,histBackup);
 let closed=false;
 await assert.rejects(restoreSnapshot(snap,live,async()=>{closed=true;}),/历史日志库/);
 assert.equal(closed,false);
 assert.equal(db.getNode(folder.id).title,liveTitleBefore);
 fs.renameSync(histBackup,snapHist);

 // 2) 损坏已登记附件字节：拒绝替换且不关闭活库
 const snapAsset=join(snap,'library','assets',asset.relativePath);
 const assetBackup=fs.readFileSync(snapAsset);
 fs.writeFileSync(snapAsset,Buffer.from('corrupted-bytes-of-same-len'));
 await assert.rejects(restoreSnapshot(snap,live,async()=>{closed=true;}),/校验失败|附件/);
 assert.equal(closed,false);
 assert.equal(db.getNode(folder.id).title,liveTitleBefore);
 fs.writeFileSync(snapAsset,assetBackup);

 // 3) 解除故障后重试：替换成功且活库恢复为快照内容、历史与附件完全一致
 db.create({kind:'topic',parentId:folder.id,title:'PostSnapshotEdit'});
 await restoreSnapshot(snap,live,async()=>{if(db.db.isOpen)db.close();});
 const reopened=new Repository(live);
 try {
  assert.equal(reopened.getNode(folder.id).title,liveTitleBefore);
  assert.equal(reopened.query("SELECT COUNT(*) AS n FROM nodes WHERE title='PostSnapshotEdit'").get().n,0);
  assert.equal(reopened.query('SELECT COUNT(*) AS n FROM hist.review_log WHERE node_id=?').get(card.id).n,1);
  assert.deepEqual(fs.readFileSync(join(reopened.dataDir,'assets',asset.relativePath)),bytes);
 } finally {
  reopened.close();
 }
});
