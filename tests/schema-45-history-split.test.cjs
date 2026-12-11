const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const {join}=require('node:path');
const {Repository,StudyService}=require('../dist/storage-test.cjs');
const repo=()=>new Repository(fs.mkdtempSync(join(os.tmpdir(),'split-')));
const names=(db,schema,type)=>
 db.query(`SELECT name FROM ${schema}.sqlite_schema WHERE type=? ORDER BY name`).all(type).map(row=>String(row.name));

test('历史大表迁入独立文件，热库只保留核心表',()=>{
 const db=repo();try{
  assert.equal(db.info().schemaVersion,46);
  assert.ok(fs.existsSync(join(db.dataDir,'history.sqlite')),'同目录生成 history.sqlite');
  const main=names(db,'main','table'),hist=names(db,'hist','table');
  for(const table of ['review_log','reading_log','study_operations','anki_review_log','review_log_node_rollup','review_log_global_rollup'])
   assert.ok(hist.includes(table),`${table} 应在历史库`);
  for(const table of ['nodes','review_cards','reading_state','card_relations','system_cards','settings','sync_op_stream'])
   assert.ok(main.includes(table),`${table} 应留在热库`);
  for(const table of ['review_log','reading_log','study_operations','anki_review_log','review_log_node_rollup','review_log_global_rollup'])
   assert.ok(!main.includes(table),`${table} 不应留在热库`);
  assert.ok(!hist.includes('nodes'),'历史库不重复存核心表');
 }finally{db.close();}
});

test('分库后复习写入、滚动汇总与事件流仍一致',async()=>{
 const db=repo();try{
  const folder=db.create({kind:'folder',title:'A'}).node;
  const service=await StudyService.create(db);
  const card=db.create({parentId:folder.id,kind:'cloze',title:'卡'}).node;
  db.save({id:card.id,revision:0,content:'问 [...] 答',answer:'答'});
  service.register(card.id);service.setEnabled(card.id,true);
  const snapshot=service.start(folder.id,'cards');
  service.grade({sessionId:snapshot.sessionId,token:snapshot.item.token,revision:snapshot.item.revision,rating:3});
  assert.equal(db.query('SELECT COUNT(*) AS n FROM review_log').get().n,1,'无前缀查询直接命中历史库');
  assert.equal(db.query('SELECT COUNT(*) AS n FROM hist.review_log').get().n,1);
  assert.ok(db.query('SELECT COUNT(*) AS n FROM review_log_node_rollup').get().n>=1,'汇总触发器跨表仍在历史库内生效');
  assert.deepEqual(db.query("SELECT kind FROM sync_op_stream WHERE kind='review'").all().map(row=>String(row.kind)),['review'],'复习事件进入同步流');
  assert.equal(db.query('PRAGMA integrity_check').get().integrity_check,'ok');
  assert.deepEqual(db.query('PRAGMA foreign_key_check').all(),[]);
 }finally{db.close();}
});

test('重开资料库后历史库内容与索引保持一致',async()=>{
 const dir=fs.mkdtempSync(join(os.tmpdir(),'split-reopen-'));
 const first=new Repository(dir);
 const folder=first.create({kind:'folder',title:'A'}).node;
 const service=await StudyService.create(first);
 const card=first.create({parentId:folder.id,kind:'cloze',title:'卡'}).node;
 first.save({id:card.id,revision:0,content:'问 [...] 答',answer:'答'});
 service.register(card.id);service.setEnabled(card.id,true);
 const snapshot=service.start(folder.id,'cards');
 service.grade({sessionId:snapshot.sessionId,token:snapshot.item.token,revision:snapshot.item.revision,rating:3});
 const before=first.query('SELECT event_id,node_id,reviewed_at FROM review_log ORDER BY event_id').all();
 first.close();

 const reopened=new Repository(dir);
 try{
  assert.equal(reopened.info().schemaVersion,46);
  assert.deepEqual(reopened.query('SELECT event_id,node_id,reviewed_at FROM review_log ORDER BY event_id').all(),before);
  const indexes=names(reopened,'hist','index');
  for(const name of ['review_log_card_time','review_log_time','idx_review_log_stats','reading_log_node_time','idx_reading_log_stats','study_session_operations','study_node_operations','anki_review_card_time'])
   assert.ok(indexes.includes(name),`历史库缺少索引 ${name}`);
  const triggers=names(reopened,'hist','trigger');
  for(const name of ['review_log_metrics_insert','review_log_rollup_undo','review_log_rollup_delete'])
   assert.ok(triggers.includes(name),`历史库缺少触发器 ${name}`);
  assert.equal(reopened.query('PRAGMA integrity_check').get().integrity_check,'ok');
 }finally{reopened.close();}
});

test('快照同时打包历史库并在校验时比对两份摘要',async()=>{
 const {writeSnapshot,validateSnapshot}=require('../dist/storage-test.cjs');
 const dir=fs.mkdtempSync(join(os.tmpdir(),'split-snapshot-'));
 const db=new Repository(dir);
 const destination=fs.mkdtempSync(join(os.tmpdir(),'split-snap-out-'));
 try{
  db.create({kind:'folder',title:'A'});
  const snapshot=await writeSnapshot(dir,destination);
  const library=join(snapshot,'library');
  assert.ok(fs.existsSync(join(library,'library.sqlite')));
  assert.ok(fs.existsSync(join(library,'history.sqlite')),'快照包含历史库');
  const manifest=JSON.parse(fs.readFileSync(join(snapshot,'manifest.json'),'utf8'));
  assert.equal(typeof manifest.librarySha256,'string');
  assert.equal(typeof manifest.historySha256,'string');
  assert.equal(await validateSnapshot(snapshot),library);
  fs.appendFileSync(join(library,'history.sqlite'),'tampered');
  await assert.rejects(validateSnapshot(snapshot),/sha256 不匹配/);
 }finally{db.close();fs.rmSync(destination,{recursive:true,force:true});}
});

test('残缺的 schema 45 快照缺少历史库或摘要时被校验拒绝',async()=>{
 const {writeSnapshot,validateSnapshot}=require('../dist/storage-test.cjs');
 const dir=fs.mkdtempSync(join(os.tmpdir(),'split-incomplete-'));
 const db=new Repository(dir);
 const destination=fs.mkdtempSync(join(os.tmpdir(),'split-incomplete-out-'));
 try{
  db.create({kind:'folder',title:'A'});
  const snap1=await writeSnapshot(dir,destination);
  fs.rmSync(join(snap1,'library','history.sqlite'));
  await assert.rejects(validateSnapshot(snap1),/缺少历史日志库/);

  const snap2=await writeSnapshot(dir,destination);
  const manifestPath=join(snap2,'manifest.json');
  const manifest=JSON.parse(fs.readFileSync(manifestPath,'utf8'));
  delete manifest.historySha256;
  fs.writeFileSync(manifestPath,JSON.stringify(manifest,null,2));
  await assert.rejects(validateSnapshot(snap2),/缺少历史日志库校验/);
 }finally{db.close();fs.rmSync(destination,{recursive:true,force:true});}
});

test('恢复快照后轮换 syncOpIndexId 并清空对端事件流游标',async()=>{
 const {writeSnapshot,restoreSnapshot,syncOpIndexId,writeSyncOpCursor,readSyncOpCursor}=require('../dist/storage-test.cjs');
 const root=fs.mkdtempSync(join(os.tmpdir(),'split-restore-'));
 const dir=join(root,'library');
 fs.mkdirSync(dir);
 const destination=fs.mkdtempSync(join(os.tmpdir(),'split-restore-out-'));
 let db=new Repository(dir);
 try{
  db.create({kind:'folder',title:'A'});
  const originalIndex=syncOpIndexId(db);
  writeSyncOpCursor(db,'peer-1','peer-idx-1',42);
  assert.equal(readSyncOpCursor(db,'peer-1','peer-idx-1'),42);
  const snapshot=await writeSnapshot(dir,destination);
  await restoreSnapshot(snapshot,dir,async()=>{db.close();});
  db=new Repository(dir);
  const rotatedIndex=syncOpIndexId(db);
  assert.ok(rotatedIndex&&rotatedIndex!==originalIndex,'恢复快照后必须轮换 syncOpIndexId');
  assert.equal(readSyncOpCursor(db,'peer-1','peer-idx-1'),0,'恢复快照后必须清空 sync_op_peer_cursor');
 }finally{db.close();fs.rmSync(destination,{recursive:true,force:true});fs.rmSync(root,{recursive:true,force:true});}
});

test('回收站彻底删除节点时同步清理 review_log_node_rollup',async()=>{
 const db=repo();try{
  const folder=db.create({kind:'folder',title:'A'}).node;
  const service=await StudyService.create(db);
  const card=db.create({parentId:folder.id,kind:'cloze',title:'卡'}).node;
  db.save({id:card.id,revision:0,content:'问 [...] 答',answer:'答'});
  service.register(card.id);service.setEnabled(card.id,true);
  const snapshot=service.start(folder.id,'cards');
  service.grade({sessionId:snapshot.sessionId,token:snapshot.item.token,revision:snapshot.item.revision,rating:3});
  assert.ok(db.query('SELECT COUNT(*) AS n FROM review_log_node_rollup WHERE node_id=?').get(card.id).n>=1);
  db.remove(card.id);
  db.trashPurge(card.id);
  assert.equal(db.query('SELECT COUNT(*) AS n FROM review_log_node_rollup WHERE node_id=?').get(card.id).n,0,'彻底删除后不残留 rollup 空壳行');
 }finally{db.close();}
});
