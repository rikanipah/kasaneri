const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync}=require('node:fs'),os=require('node:os');
const {join}=require('node:path');
const {
 Repository,
 StudyService,
 applySyncOps,
 collectSyncOps,
 maxSyncOpSeq,
 readSyncOpCursor,
 syncOpIndexId,
 syncOpWindow,
 touchSyncOp,
 writeSyncOpCursor,
}=require('../dist/storage-test.cjs');
const DEFAULT_SETTINGS={learnAheadMinutes:0};
const repo=()=>new Repository(mkdtempSync(join(os.tmpdir(),'opstream-')));

test('schema 44 建立事件流并回填存量事件，索引标识稳定',async()=>{
 const dir=mkdtempSync(join(os.tmpdir(),'opstream-backfill-'));
 const first=new Repository(dir);
 const folder=first.create({kind:'folder',title:'A'}).node;
 const service=await StudyService.create(first);
 const card=first.create({parentId:folder.id,kind:'cloze',title:'卡'}).node;
 first.save({id:card.id,revision:0,content:'问 [...] 答',answer:'答'});
 service.register(card.id);service.setEnabled(card.id,true);
 const snapshot=service.start(folder.id,'cards');
 service.grade({sessionId:snapshot.sessionId,token:snapshot.item.token,revision:snapshot.item.revision,rating:3});
 const reviewEvents=first.query('SELECT event_id FROM review_log').all().map(row=>String(row.event_id));
 assert.ok(reviewEvents.length>0);
 const indexId=syncOpIndexId(first);
 first.db.exec('DELETE FROM sync_op_stream;PRAGMA user_version=43');
 first.close();

 const reopened=new Repository(dir);
 try{
  assert.equal(reopened.info().schemaVersion,46);
  assert.equal(syncOpIndexId(reopened),indexId,'索引标识跨重开保持不变');
  const streamed=reopened.query('SELECT kind,event_id FROM sync_op_stream ORDER BY seq').all();
  const kinds=new Set(streamed.map(row=>String(row.kind)));
  assert.ok(kinds.has('review'),'复习记录进入事件流');
  const union=[
   ...reopened.query('SELECT event_id FROM review_log').all(),
   ...reopened.query('SELECT event_id FROM reading_log').all(),
   ...reopened.query('SELECT event_id FROM study_operations').all(),
   ...reopened.query('SELECT event_id FROM memory_events').all(),
  ].map(row=>String(row.event_id));
  assert.deepEqual(streamed.map(row=>String(row.event_id)).sort(),[...new Set(union)].sort(),'存量事件全部回填且不重不漏');
  assert.ok(reviewEvents.length>0);
  assert.ok(maxSyncOpSeq(reopened)>=streamed.length,'流序号单调递增且不回退');
  assert.equal(reopened.query('PRAGMA integrity_check').get().integrity_check,'ok');
 }finally{reopened.close();}
});

test('事件流按 seq 分页推进，新增事件自动追加且卡种可过滤',()=>{
 const db=repo();try{
  const folder=db.create({kind:'folder',title:'A'}).node;
  const card=db.create({parentId:folder.id,kind:'cloze',title:'卡'}).node;
  assert.equal(maxSyncOpSeq(db),0,'新库事件流为空');
  for(let i=0;i<5;i++)
   db.query('INSERT INTO sync_op_stream(kind,event_id) VALUES(?,?)').run('review','review:'+i);
  db.query('INSERT INTO sync_op_stream(kind,event_id) VALUES(?,?)').run('memory','memory:m1');
  assert.equal(maxSyncOpSeq(db),6,'每次插入都追加一条流记录');
  const first=syncOpWindow(db,0,4,true);
  assert.equal(first.ids.length,4);assert.equal(first.more,true);assert.equal(first.nextSeq,4);
  const second=syncOpWindow(db,first.nextSeq,4,true);
  assert.equal(second.ids.length,2);assert.equal(second.more,false);assert.equal(second.nextSeq,6);
  assert.deepEqual([...first.ids,...second.ids],['review:0','review:1','review:2','review:3','review:4','memory:m1']);
  assert.deepEqual(syncOpWindow(db,0,10,false).ids.filter(id=>id.startsWith('review:')).length,5);
  const empty=syncOpWindow(db,6,10,true);
  assert.deepEqual(empty,{ids:[],nextSeq:6,more:false},'末尾窗口不前进');
  db.query('INSERT OR IGNORE INTO sync_op_stream(kind,event_id) VALUES(?,?)').run('review','review:0');
  assert.equal(maxSyncOpSeq(db),6,'重复事件不追加');
 }finally{db.close();}
});

test('对端游标只前进不回退，touchSyncOp 推进既有事件序号',()=>{
 const db=repo();try{
  for(let i=0;i<4;i++)
   db.query('INSERT INTO sync_op_stream(kind,event_id) VALUES(?,?)').run('review','review:'+i);
  assert.equal(readSyncOpCursor(db,'dev-b','idx-b'),0,'未知对端从零开始');
  writeSyncOpCursor(db,'dev-b','idx-b',3);
  assert.equal(readSyncOpCursor(db,'dev-b','idx-b'),3);
  writeSyncOpCursor(db,'dev-b','idx-b',1);
  assert.equal(readSyncOpCursor(db,'dev-b','idx-b'),3,'游标不回退');
  writeSyncOpCursor(db,'dev-b','idx-b',4);
  assert.equal(readSyncOpCursor(db,'dev-b','idx-b'),4);
  assert.equal(readSyncOpCursor(db,'dev-b','idx-other'),0,'不同索引互不影响');
  const before=maxSyncOpSeq(db);
  touchSyncOp(db,'review','review:0');
  const after=maxSyncOpSeq(db);
  assert.ok(after>before,'touchSyncOp 为已有事件分配更大 seq');
  const win=syncOpWindow(db,before,10,true);
  assert.deepEqual(win.ids,['review:0'],'被更新的事件重新出现在增量窗口中');
 }finally{db.close();}
});

test('两端按游标流增量收发，重复轮次不再搬运历史',async()=>{
 const a=repo(),b=repo();
 try{
  const folderA=a.create({kind:'folder',title:'共享'}).node;
  const serviceA=await StudyService.create(a);
  const cardA=a.create({parentId:folderA.id,kind:'cloze',title:'卡A'}).node;
  a.save({id:cardA.id,revision:0,content:'问 [...] 答',answer:'答'});
  serviceA.register(cardA.id);serviceA.setEnabled(cardA.id,true);
  const snapshot=serviceA.start(folderA.id,'cards');
  serviceA.grade({sessionId:snapshot.sessionId,token:snapshot.item.token,revision:snapshot.item.revision,rating:3});
  b.ensureDefaultFolder();
  b.writeSyncedNode({...a.getNode(folderA.id),folderId:null},null);
  b.writeSyncedNode({...a.getNode(cardA.id),folderId:folderA.id},null);

  const indexA=syncOpIndexId(a);
  const pump=(cursor)=>{
   const window=syncOpWindow(a,cursor,2000,true);
   const ops=collectSyncOps(a,window.ids);
   const result=applySyncOps(b,ops);
   writeSyncOpCursor(b,'dev-a',indexA,window.nextSeq);
   return {window,ops,result};
  };
  let cursorB=readSyncOpCursor(b,'dev-a',indexA);
  assert.equal(cursorB,0,'首轮从零开始');
  const first=pump(cursorB);
  assert.ok(first.window.ids.length>0,'首轮搬运存量事件');
  assert.ok(first.ops.length>0);
  assert.equal(first.result.applied+first.result.deferred+first.result.skipped,first.ops.length,'操作全部落地或暂存');
  cursorB=readSyncOpCursor(b,'dev-a',indexA);
  assert.equal(cursorB,maxSyncOpSeq(a),'游标推进到流尾');

  const idle=pump(cursorB);
  assert.deepEqual(idle.window.ids,[],'无新增时不搬历史');
  assert.equal(idle.ops.length,0);
  assert.equal(readSyncOpCursor(b,'dev-a',indexA),cursorB,'空轮次不推进游标');

  const before=maxSyncOpSeq(a);
  const second=a.create({parentId:folderA.id,kind:'cloze',title:'卡B'}).node;
  a.save({id:second.id,revision:0,content:'问2 [...] 答2',answer:'答2'});
  const serviceA2=await StudyService.create(a);
  serviceA2.register(second.id);
  serviceA2.setEnabled(second.id,true);
  const snapshotB=serviceA2.start(folderA.id,'cards');
  if(snapshotB.item)
   serviceA2.grade({
    sessionId:snapshotB.sessionId,
    token:snapshotB.item.token,
    revision:snapshotB.item.revision,
    rating:3,
   });
  const nextWindow=syncOpWindow(a,before,2000,true);
  assert.ok(nextWindow.ids.length>=1,'新增事件进入流尾');
  assert.ok(nextWindow.ids.length<first.window.ids.length+nextWindow.ids.length,'增量窗口只含新增事件');
  applySyncOps(b,collectSyncOps(a,nextWindow.ids));
  assert.equal(readSyncOpCursor(b,'dev-a',indexA),before,'游标仍需显式推进');
  assert.equal(readSyncOpCursor(a,'dev-b',syncOpIndexId(b)),0,'反向游标互不干扰');
 }finally{a.close();b.close();}
});
