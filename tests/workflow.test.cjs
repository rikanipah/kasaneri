const {test,after}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {Repository,StudyService,CardCatalog,readSnapshotSchemaVersion,writeSnapshot,validateSnapshot,restoreSnapshot}=require('../dist/storage-test.cjs');
// 用系统临时目录并在测试结束时删除，避免每次跑测试都往 test-data 里堆临时库。
const created=[];
after(()=>{for(const dir of created)fs.rmSync(dir,{recursive:true,force:true});});
const repo=()=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'kasaneri-workflow-'));created.push(dir);return new Repository(dir);};
const create=(db,service,parentId,kind='cloze')=>{const n=db.create({parentId,kind,title:'卡片'}).node;db.save({id:n.id,revision:0,content:'问题',answer:kind==='cloze'?'答案':''});service.register(n.id);return n;};
const grade=(s,p,rating)=>s.grade({sessionId:p.sessionId,token:p.item.token,revision:p.item.revision,rating});
test('snapshot schema inspection accepts v8 without migrating it and rejects a future schema',async()=>{
 const db=repo(),file=path.join(db.dataDir,'library.sqlite');
 let reopened;
 try{
  const folder=db.create({kind:'folder',title:'迁移检查'}).node;
  const service=await StudyService.create(db),card=create(db,service,folder.id,'material');
  db.query('UPDATE reading_state SET reading_position=?,reps=? WHERE node_id=?').run(17,2,card.id);
  db.db.exec('DROP TABLE card_dependency_overrides;DROP TABLE card_relations;ALTER TABLE reading_state DROP COLUMN postponed_at;PRAGMA user_version=8');
  const before=db.query('SELECT * FROM reading_state WHERE node_id=?').get(card.id);
  assert.equal(readSnapshotSchemaVersion(file),8);
  assert.equal(db.info().schemaVersion,8);
  db.close();
  reopened=new Repository(db.dataDir);
  assert.equal(readSnapshotSchemaVersion(file),47);
  const {postponed_at,...after}=reopened.query('SELECT * FROM reading_state WHERE node_id=?').get(card.id);
  assert.equal(postponed_at,0);
  assert.deepEqual(after,{...before});
  assert.equal(reopened.getNode(card.id).content,'问题');
  reopened.db.exec('PRAGMA user_version=999');
  assert.throws(()=>readSnapshotSchemaVersion(file),/来自更新版本/);
 }finally{try{db.close();}catch{}reopened?.close();}
});
test('online snapshot captures committed WAL data and attachments as a standalone database',async()=>{
 const {DatabaseSync}=require('node:sqlite');
 const db=repo(),destination=fs.mkdtempSync(path.join(os.tmpdir(),'kasaneri-snapshots-'));
 let copied;
 try{
  db.db.exec('PRAGMA wal_autocheckpoint=0');
  const folder=db.create({kind:'folder',title:'数据备份'}).node;
  const card=db.create({kind:'topic',parentId:folder.id,title:'已保存'}).node;
  const assetDir=path.join(db.dataDir,'assets');
  fs.mkdirSync(assetDir,{recursive:true});
  fs.writeFileSync(path.join(assetDir,'example.bin'),'附件字节');
  assert.ok(fs.statSync(path.join(db.dataDir,'library.sqlite-wal')).size>0);
  db.db.exec('BEGIN');
  db.query('UPDATE nodes SET title=? WHERE id=?').run('未提交',card.id);
  const snapshot=await writeSnapshot(db.dataDir,destination);
  assert.match(path.basename(snapshot),/^Kasaneri-快照-/u);
  db.db.exec('ROLLBACK');
  db.rename(card.id,'备份之后');
  const library=await validateSnapshot(snapshot);
  const manifestPath=path.join(snapshot,'manifest.json');
  const manifest=JSON.parse(fs.readFileSync(manifestPath,'utf8'));
  assert.equal(manifest.app,'kasaneri');
  for(const app of ['leafloop','IncrementalReading']){
   fs.writeFileSync(manifestPath,JSON.stringify({...manifest,app}));
   assert.equal(await validateSnapshot(snapshot),library);
  }
  fs.writeFileSync(manifestPath,JSON.stringify(manifest));
  assert.deepEqual(fs.readdirSync(library).sort(),['assets','history.sqlite','library.sqlite']);
  assert.equal(fs.readFileSync(path.join(library,'assets','example.bin'),'utf8'),'附件字节');
  const database=path.join(library,'library.sqlite');
  copied=new DatabaseSync(database,{readOnly:true});
  assert.equal(copied.prepare('SELECT title FROM nodes WHERE id=?').get(card.id).title,'已保存');
  assert.equal(copied.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  copied.close();copied=null;
  fs.appendFileSync(database,'tampered');
  await assert.rejects(validateSnapshot(snapshot),/sha256 不匹配/);
  const incomplete=path.join(destination,'unavailable');
  await assert.rejects(writeSnapshot(incomplete,destination));
  assert.deepEqual(fs.readdirSync(destination),[path.basename(snapshot)]);
 }finally{copied?.close();db.close();}
});
test('snapshot rejects a structurally invalid library before publishing or replacing it',async()=>{
 const db=repo(), clean=repo();
 const destination=fs.mkdtempSync(path.join(os.tmpdir(),'kasaneri-invalid-snapshot-'));
 created.push(destination);
 const staged=path.join(destination,'invalid');
 try{
  db.db.exec('CREATE TABLE integrity_fixture(value INTEGER); INSERT INTO integrity_fixture VALUES(1);');
  const {rootpage}=db.query("SELECT rootpage FROM sqlite_schema WHERE name='integrity_fixture'").get();
  const {page_size}=db.query('PRAGMA page_size').get();
  db.close();
  const invalidDatabase=path.join(db.dataDir,'library.sqlite');
  const descriptor=fs.openSync(invalidDatabase,'r+');
  try{fs.writeSync(descriptor,Buffer.from([0]),0,1,(rootpage-1)*page_size);}
  finally{fs.closeSync(descriptor);}
  assert.equal(readSnapshotSchemaVersion(invalidDatabase),47);
  await assert.rejects(writeSnapshot(db.dataDir,destination),/完整性校验失败/);
  assert.deepEqual(fs.readdirSync(destination),[]);
  const folder=clean.create({kind:'folder',title:'当前资料库'}).node;
  fs.mkdirSync(path.join(staged,'library'),{recursive:true});
  fs.writeFileSync(path.join(staged,'manifest.json'),JSON.stringify({app:'kasaneri'}));
  fs.copyFileSync(invalidDatabase,path.join(staged,'library','library.sqlite'));
  let closed=false;
  await assert.rejects(restoreSnapshot(staged,clean.dataDir,async()=>{closed=true;}),/完整性校验失败/);
  assert.equal(closed,false);
  assert.equal(clean.getNode(folder.id).title,'当前资料库');
 }finally{try{db.close();}catch{}clean.close();}
});
test('snapshot restore stages the new library and puts back the original if replacement fails',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'kasaneri-restore-'));
 const live=path.join(root,'library');
 const db=new Repository(live);
 const folder=db.create({kind:'folder',title:'快照中的名字'}).node;
 const snapshot=await writeSnapshot(live,root);
 db.rename(folder.id,'当前库中的名字');db.close();
 const before=fs.readFileSync(path.join(live,'library.sqlite'));
 await assert.rejects(restoreSnapshot(snapshot,live,async()=>{
  const stage=fs.readdirSync(root).find(name=>name.startsWith('.ir-restore-'));
  fs.renameSync(path.join(root,stage,'library'),path.join(root,stage,'unavailable'));
 }),{code:'ENOENT'});
 assert.deepEqual(fs.readFileSync(path.join(live,'library.sqlite')),before);
 assert.ok(!fs.readdirSync(root).some(name=>name.startsWith('import-backup-')||name.startsWith('.ir-restore-')));
 const previous=await restoreSnapshot(snapshot,live,async()=>{});
 assert.deepEqual(fs.readFileSync(path.join(previous,'library.sqlite')),before);
 const imported=new Repository(live);
 try{assert.equal(imported.getNode(folder.id).title,'快照中的名字');}
 finally{imported.close();}
});
test('new tests start in push; enrollment, suspension and type conversion preserve content, children and memory',async()=>{
 const db=repo();try{
  const f=db.create({kind:'folder',title:'牌组'}).node,s=await StudyService.create(db),c=create(db,s,f.id);
  assert.equal(s.config().settings.enableShortTerm,true);assert.equal(s.start().item,null);
  let p=s.start(null,'reading');assert.equal(p.item.id,c.id);assert.equal(p.item.isTest,true);
  // 首次稍后在下一学习日的日切到期，读完保留阅读增长间隔。
  const later=new Date(p.item.pushPreview.later);
  assert.equal(later.getHours(),s.config().settings.dayStartHour);
  assert.equal(later.getMinutes(),0);
  assert.equal(later.getSeconds(),0);
  assert.ok(p.item.pushPreview.later>Date.now());
  const untouched=db.query('SELECT state FROM review_cards WHERE node_id=?').get(c.id).state;
  p=s.grade({sessionId:p.sessionId,token:p.item.token,revision:p.item.revision,action:'read'});assert.equal(p.item,null);s.undo();assert.equal(db.query('SELECT state FROM review_cards WHERE node_id=?').get(c.id).state,untouched);
  s.setEnabled(c.id,true);assert.equal(s.start(null,'reading').item,null);p=s.start();assert.equal(p.item.id,c.id);grade(s,p,4);
  const remembered=db.query('SELECT state FROM review_cards WHERE node_id=?').get(c.id).state;s.setEnabled(c.id,false);assert.equal(s.start(null,'reading').item.id,c.id);
  assert.equal(new CardCatalog(db).list({status:'push'}).items[0].id,c.id);
  const child=create(db,s,c.id,'material');s.changeKind(c.id,'topic');assert.equal(db.getNode(child.id).parentId,c.id);assert.equal(db.getNode(c.id).content,'问题\n\n---\n\n答案');assert.equal(db.getNode(c.id).answer,'');assert.equal(db.query('SELECT state FROM review_cards WHERE node_id=?').get(c.id).state,remembered);
  s.changeKind(c.id,'cloze');assert.equal(s.nodeState(c.id).reviewEnabled,false);assert.equal(s.nodeState(c.id).pushEnabled,true);assert.equal(db.getNode(c.id).content,'问题\n\n---\n\n答案');assert.equal(db.getNode(c.id).answer,'');
  s.setPushEnabled(c.id,false);assert.equal(s.nodeState(c.id).pushEnabled,false);
  // 1.210：复习记录里还会混进排程事件（加入复习/待办暂停/返回复习等），这里只数真正的评分行
  assert.equal(s.cardInfo({id:c.id}).history.filter(row=>row.kind==='review').length,1);
 }finally{db.close();}
});
test('a fixed push deferral preserves the reading interval and count, previews the exact date and can be undone',async()=>{
 const db=repo();let now=Date.now()+60000;
 try{
  const folder=db.create({kind:'folder',title:'待办测试'}).node;
  const service=await StudyService.create(db,()=>now),card=create(db,service,folder.id,'topic');
  const day=86400000,config=service.config();
  assert.equal(config.settings.readingLaterDays,1);
  let item=service.start(null,'reading');
  service.grade({sessionId:item.sessionId,token:item.item.token,revision:item.item.revision,action:'read'});
  const state=()=>db.query('SELECT due_at,interval_ms,reps,last_read_at FROM reading_state WHERE node_id=?').get(card.id);
  const before=state();now=before.due_at;
  await service.saveConfig({settings:{...config.settings,readingLaterDays:3},shortcuts:config.shortcuts});
  item=service.refresh();
  const postponed=new Date(now);postponed.setHours(config.settings.dayStartHour,0,0,0);
  if(postponed.getTime()>now)postponed.setDate(postponed.getDate()-1);
  postponed.setDate(postponed.getDate()+3);
  assert.equal(item.item.pushPreview.later,postponed.getTime());
  assert.equal(item.item.pushPreview.laterDays,3);
  assert.ok(item.item.pushPreview.read>=now+day);
  assert.ok(item.item.pushPreview.readDays>=1);
  service.grade({sessionId:item.sessionId,token:item.item.token,revision:item.item.revision,action:'later'});
  assert.deepEqual({...state()},{...before,due_at:postponed.getTime(),last_read_at:now});
  assert.equal(service.undo().item.id,card.id);
  assert.deepEqual(state(),before);
 }finally{db.close();}
});
test('leech tag/suspension and undo follow deck settings; forecasts use actual FSRS memory',async()=>{
 const db=repo();let now=Date.now()+60000;try{
  const f=db.create({kind:'folder',title:'牌组'}).node,s=await StudyService.create(db,()=>now),c=create(db,s,f.id);
  await s.saveDeckConfig({folderId:'review-deck:default',overrides:{leechThreshold:1,leechAction:'suspend'}});
  const pre=s.startDeck(f.id,'reading');
  s.grade({sessionId:pre.sessionId,token:pre.item.token,revision:pre.item.revision,action:'read'});
  const reading=()=>db.query('SELECT enabled,due_at,interval_ms,reps,last_read_at FROM reading_state WHERE node_id=?').get(c.id);
  const readingHistory=()=>db.query('SELECT event_id,action,undone_at FROM reading_log WHERE node_id=?').all(c.id);
  const history=readingHistory();
  s.setEnabled(c.id,true);
  const before=reading();
  assert.equal(before.reps,1);
  let p=s.start();grade(s,p,4);
  now=Number(db.query('SELECT due_at FROM review_cards WHERE node_id=?').get(c.id).due_at);p=s.refresh();assert.equal(p.item.id,c.id);grade(s,p,1);
  assert.equal(s.nodeState(c.id).reviewEnabled,false);assert.equal(s.nodeState(c.id).pushEnabled,true);assert.equal(s.statistics().summary.leeches,1);
  assert.deepEqual({...reading()},{enabled:1,due_at:now,interval_ms:0,reps:0,last_read_at:null});
  assert.deepEqual(readingHistory(),history);
  const info=s.cardInfo({id:c.id,horizon:90});assert.equal(info.curve.length,81);
  assert.equal(info.history.filter(row=>row.kind==='review').length,2);
  assert.ok(info.curve[0].probability>=info.curve.at(-1).probability);
  p=s.undo();assert.equal(s.nodeState(c.id).reviewEnabled,true);assert.equal(s.nodeState(c.id).pushEnabled,false);assert.equal(s.cardInfo({id:c.id}).tags.includes('leech'),false);
  assert.deepEqual(reading(),before);
  assert.deepEqual(readingHistory(),history);
  await s.saveDeckConfig({folderId:'review-deck:default',overrides:{leechThreshold:1,leechAction:'tag'}});p=s.refresh();grade(s,p,1);assert.equal(s.nodeState(c.id).reviewEnabled,true);assert.equal(s.cardInfo({id:c.id}).tags.includes('leech'),true);
  assert.equal(new CardCatalog(db).list({status:'leech'}).total,1);assert.equal(db.query('PRAGMA integrity_check').get().integrity_check,'ok');
 }finally{db.close();}
});
test('two reviews can be undone before undoing the creation of an extracted card',async()=>{
 const db=repo();let now=Date.now()+60000;
 try{
  const folder=db.create({kind:'folder',title:'额度测试'}).node;
  const service=await StudyService.create(db,()=>now);
  const source=create(db,service,folder.id,'topic');
  const card=db.create({kind:'cloze',parentId:source.id,from:0,to:1,revision:db.getNode(source.id).revision,content:'检测内容',answer:'答案'}).node;
  service.register(card.id);
  service.setEnabled(card.id,true);
  await service.saveDeckConfig({folderId:'review-deck:default',overrides:{leechThreshold:1,leechAction:'suspend'}});
  grade(service,service.start(),4);
  assert.throws(()=>db.undoCreation(card.id),/已有复习记录/);
  now=Number(db.query('SELECT due_at FROM review_cards WHERE node_id=?').get(card.id).due_at);
  grade(service,service.refresh(),1);
  assert.equal(service.nodeState(card.id).pushEnabled,true);
  service.undo();
  assert.equal(service.nodeState(card.id).pushEnabled,false);
  service.undo();
  const logs=db.query('SELECT undone_at FROM review_log WHERE node_id=?').all(card.id);
  assert.equal(logs.length,2);
  assert.ok(logs.every(log=>log.undone_at!==null));
  assert.equal(db.undoCreation(card.id).parentId,source.id);
  assert.equal(db.getNode(card.id),null);
 }finally{db.close();}
});
test('schema 5 upgrade keeps the short-step setting and enrolls paused tests in push without resetting FSRS or history',async()=>{
 const db=repo();let reopened;try{
  const f=db.create({kind:'folder',title:'牌组'}).node,s=await StudyService.create(db),c=create(db,s,f.id);s.setEnabled(c.id,true);grade(s,s.start(),4);s.setEnabled(c.id,false);
  const before=db.query('SELECT * FROM review_cards').all(),logs=db.query('SELECT * FROM review_log').all();const cfg=s.config();await s.saveConfig({settings:{...cfg.settings,enableShortTerm:true},shortcuts:cfg.shortcuts});
  db.db.exec('DROP TABLE card_dependency_overrides;DROP TABLE card_relations;DROP INDEX nodes_push_ready;DROP INDEX IF EXISTS idx_nodes_study_counts;DROP TRIGGER IF EXISTS nodes_study_denorm_update;DROP TRIGGER IF EXISTS review_cards_denorm_insert;DROP TRIGGER IF EXISTS review_cards_denorm_enabled;DROP TRIGGER IF EXISTS review_cards_denorm_delete;DROP TRIGGER IF EXISTS reading_state_denorm_insert;ALTER TABLE nodes DROP COLUMN push_ready;DROP TABLE node_tags;DROP TABLE IF EXISTS trash;ALTER TABLE reading_state DROP COLUMN reading_position;ALTER TABLE reading_state DROP COLUMN postponed_at;PRAGMA user_version=5');const dir=db.dataDir;db.close();reopened=new Repository(dir);
  assert.equal(reopened.info().schemaVersion,47);assert.deepEqual(reopened.query('SELECT * FROM review_cards').all(),before);assert.deepEqual(reopened.query('SELECT * FROM review_log').all(),logs);
  // 1.133：迁移不再强制关闭学习步骤；旧值被清掉后回到默认（启用）
  assert.equal(reopened.getSetting('studySettings').enableShortTerm,undefined);
  const upgraded=await StudyService.create(reopened);assert.equal(upgraded.config().settings.enableShortTerm,true);
  assert.equal(reopened.query('SELECT enabled FROM reading_state WHERE node_id=?').get(c.id).enabled,1);
 }finally{try{db.close();}catch{}reopened?.close();}
});
// DSH-04：快照版本检查在「版本号受支持但没有资料库表」时应报错
test('snapshot schema inspection rejects a database that has no library tables',()=>{
 const {DatabaseSync}=require('node:sqlite');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'kasaneri-snapshot-schema-'));
 const file=path.join(dir,'library.sqlite');
 const db=new DatabaseSync(file);
 try{db.exec('CREATE TABLE unrelated(id TEXT);PRAGMA user_version=9;');}finally{db.close();}
 // 版本号本身受支持，但缺少 nodes 表 —— 不能当成有效资料库
  assert.throws(()=>readSnapshotSchemaVersion(file),/缺少有效的资料库/);
});

test('repeated later keeps reading progress and uses the next local study day across cutoff',async()=>{
 const {normalizeSettings}=require('../dist/storage-test.cjs');
 assert.equal(normalizeSettings({readingLaterDays:0}).readingLaterDays,1);
 assert.equal(normalizeSettings({readingLaterDays:'0'}).readingLaterDays,1);
 assert.equal(normalizeSettings({readingLaterDays:7}).readingLaterDays,7);
 for(const hour of [3,5]){
  const db=repo();let now=new Date(2026,10,30,hour,30).getTime();
  try{
   const service=await StudyService.create(db,()=>now),config=service.config();
   await service.saveConfig({settings:{...config.settings,dayStartHour:4},shortcuts:config.shortcuts});
   const folder=db.create({kind:'folder',title:'稍后边界'}).node;
   const card=create(db,service,folder.id,'topic');
   const state=()=>db.query('SELECT due_at,interval_ms,reps FROM reading_state WHERE node_id=?').get(card.id);
   const original=state();
   for(let i=0;i<5;i++){
    const snapshot=service.start(null,'reading');
    assert.equal(snapshot.item.id,card.id);
    const expected=new Date(2026,10,30+(hour<4?0:1)+i,4).getTime();
    assert.equal(snapshot.item.pushPreview.later,expected);
    service.grade({sessionId:snapshot.sessionId,token:snapshot.item.token,revision:snapshot.item.revision,action:'later'});
    assert.equal(state().due_at,expected);
    assert.equal(state().interval_ms,original.interval_ms);
    assert.equal(state().reps,original.reps);
    now=expected;
   }
  }finally{db.close();}
 }
});

test('enrollment explicitly preserves or resets memory, keeps history and can undo either choice',async()=>{
 const db=repo();let now=new Date(2026,11,1,12).getTime();
 try{
  const service=await StudyService.create(db,()=>now),folder=db.create({kind:'folder',title:'入队验收'}).node;
  await service.hierarchyChanged();
  const card=create(db,service,folder.id);
  service.setEnabled(card.id,true);
  grade(service,service.startDeck(folder.id,'cards'),4);
  service.setEnabled(card.id,false);
  const schedule=()=>({
   review:db.query('SELECT state,due_at,enabled,stage FROM review_cards WHERE node_id=?').get(card.id),
   reading:db.query('SELECT enabled,due_at,interval_ms,reps,last_read_at FROM reading_state WHERE node_id=?').get(card.id),
  });
  const old=schedule();
  const history=()=>db.query('SELECT event_id,rating,before_state,after_state FROM review_log WHERE node_id=? ORDER BY event_id').all(card.id);
  const rememberedHistory=history();
  now+=60000;
  const preserved=service.setEnabled(card.id,true,'preserve');
  assert.equal(schedule().review.state,old.review.state);
  assert.equal(schedule().review.due_at,old.review.due_at);
  assert.equal(schedule().reading.enabled,0);
  service.restoreEnabledBatch([preserved],true);
  assert.deepEqual(schedule(),old);
  const restarted=service.setEnabled(card.id,true,'new');
  const fresh=JSON.parse(schedule().review.state);
  assert.equal(fresh.reps,0);
  assert.equal(fresh.stability,0);
  assert.equal(fresh.lastReviewAt,null);
  assert.equal(schedule().review.stage,0);
  assert.equal(schedule().review.due_at,now);
  assert.equal(schedule().reading.enabled,0);
  assert.deepEqual(history(),rememberedHistory);
  service.restoreEnabledBatch([restarted],true);
  assert.deepEqual(schedule(),old);
  assert.deepEqual(history(),rememberedHistory);
  assert.throws(()=>service.setEnabled(card.id,true,'invalid'),/复习模式/);
 }finally{db.close();}
});

test('pausing review starts fresh reading progress while preserving memory, reading history and undo',async()=>{
 const db=repo();let now=new Date(2026,11,1,12).getTime();
 try{
  const service=await StudyService.create(db,()=>now),folder=db.create({kind:'folder',title:'暂停进度'}).node;
  await service.hierarchyChanged();
  const card=create(db,service,folder.id);
  for(let i=0;i<2;i++){
   const p=service.startDeck(folder.id,'reading');
   service.grade({sessionId:p.sessionId,token:p.item.token,revision:p.item.revision,action:'read'});
   now=db.query('SELECT due_at FROM reading_state WHERE node_id=?').get(card.id).due_at;
  }
  service.setEnabled(card.id,true);
  grade(service,service.startDeck(folder.id,'cards'),4);
  const reading=()=>db.query('SELECT enabled,due_at,interval_ms,reps,last_read_at,reading_position FROM reading_state WHERE node_id=?').get(card.id);
  const memory=()=>db.query('SELECT state,due_at,stage FROM review_cards WHERE node_id=?').get(card.id);
  const logs=()=>db.query('SELECT event_id,after_state FROM reading_log WHERE node_id=? ORDER BY event_id').all(card.id);
  const before=reading(),remembered=memory(),history=logs();
  assert.ok(before.reps>0);
  now++;
  const pausedDue=new Date(now);pausedDue.setHours(4,0,0,0);
  const change=service.setEnabled(card.id,false);
  assert.deepEqual({...reading()},{...before,enabled:1,due_at:pausedDue.getTime(),interval_ms:0,reps:0,last_read_at:null});
  assert.deepEqual(memory(),remembered);
  assert.deepEqual(logs(),history);
  assert.equal(service.setEnabled(card.id,false),null);
  service.restoreEnabledBatch([change],true);
  assert.deepEqual(reading(),before);
  assert.deepEqual(memory(),remembered);
  assert.deepEqual(logs(),history);
  const second=create(db,service,folder.id);
  service.setEnabled(second.id,true);
  const batch=service.setEnabledBatch([card.id,second.id],false);
  assert.equal(batch.length,2);
  assert.deepEqual({...reading()},{...before,enabled:1,due_at:pausedDue.getTime(),interval_ms:0,reps:0,last_read_at:null});
  assert.deepEqual(memory(),remembered);
  assert.deepEqual(logs(),history);
  assert.equal(service.nodeState(second.id).pushEnabled,true);
  service.restoreEnabledBatch(batch,true);
  assert.deepEqual(reading(),before);
  assert.deepEqual(memory(),remembered);
  assert.deepEqual(logs(),history);
  assert.equal(service.nodeState(second.id).reviewEnabled,true);
 }finally{db.close();}
});
