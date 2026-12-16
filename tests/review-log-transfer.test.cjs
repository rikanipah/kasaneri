/** 复习记录跨库导出、事件登记、同步重放与故障恢复。 */
const test = require('node:test');
const { createHash } = require('node:crypto');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, copyFileSync, mkdirSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Worker } = require('node:worker_threads');
const {
  Repository, StudyService, CardRelations, CardDependencies, DatabaseClient, applySyncOps, collectSyncIds, collectSyncOps, createEventIndexReader,
  exportSelectedCardsToDirectory, mergeLibraryIntoRepository, maxSyncOpSeq, syncOpIndexId,
  syncOpWindow, writeSyncOpCursor, readSyncOpCursor,
} = require('../dist/storage-test.cjs');

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kn-transfer-delta-'));
  const repos = new Set();
  function open(name) {
    const db = new Repository(join(dir, name), join(dir, name + '-trash'));
    repos.add(db);
    return db;
  }
  function close(db) {
    if (repos.delete(db)) db.close();
  }
  t.after(() => {
    for (const db of repos) db.close();
    rmSync(dir, {recursive: true, force: true});
  });
  return { dir, open, close };
}

async function grade(db, title = '真实评分') {
  const folder = db.create({kind:'folder', title: '牌组 ' + title}).node;
  const service = await StudyService.create(db);
  const {id} = db.create({kind:'cloze', parentId: folder.id, title, content: '问 […]', answer: '答'}).node;
  service.register(id);
  service.setEnabled(id, true);
  const s = service.start(folder.id, 'cards');
  assert.equal(s.item.id, id);
  service.grade({sessionId:s.sessionId, token:s.item.token, revision:s.item.revision, rating:3});
  return {id, eventId:s.item.token, sessionId:s.sessionId, service};
}

function reviews(db, since=0, study=true) {
  const page=syncOpWindow(db, since, 5000, study);
  return collectSyncOps(db,page.ids).filter(op=>op.kind==='fsrs');
}

test('实评在源库、单卡暂存和合并后的增量窗口都可见；合并使用新卡与新事件 ID', async t=>{
  const f=fixture(t), source=f.open('source');
  const {id,eventId}=await grade(source);
  const [original]=reviews(source);
  assert.equal(original.id,eventId);
  const other=await grade(source,'不在选择中');
  const stageDir=join(f.dir,'stage');
  const exp=exportSelectedCardsToDirectory(source,[id,id],stageDir);
  assert.equal(exp.reviews,1);
  const staged=f.open('stage');
  const target=f.open('target');
  const prior=await grade(target,'原有记录');
  const high=maxSyncOpSeq(target);
  const merged=mergeLibraryIntoRepository(target,stageDir,'迁移');
  assert.equal(merged.reviews,1);
  const a=reviews(staged), b=reviews(target,high);
  t.diagnostic(JSON.stringify({source:reviews(source).length,staged:a.length,merged:b.length}));
  assert.deepEqual(a,[original]);
  assert.ok(!a.some(x=>x.id===other.eventId));
  assert.equal(b.length,1);
  assert.notEqual(b[0].id,eventId);
  assert.notEqual(b[0].nodeId,id);
  assert.equal(target.getNode(b[0].nodeId).title,'真实评分');
  assert.deepEqual(reviews(target).map(row=>row.id),[prior.eventId,b[0].id]);
  assert.deepEqual(reviews(target,high,false),b);
  assert.equal(b[0].reviewedAt,original.reviewedAt);
  assert.equal(b[0].rating,original.rating);
  assert.equal(b[0].algorithmVersion,original.algorithmVersion);
  assert.equal(b[0].undoneAt,null);
  assert.equal(target.query('PRAGMA foreign_key_check').get(),undefined);
});

test('仅重映射已知 FSRS 标识；保留原始历史、非标 JSON、嵌套未知字段和评价事实', async t=>{
  const f=fixture(t), source=f.open('source');
  const {id,eventId}=await grade(source);
  const [op]=reviews(source);
  const details=JSON.parse(op.details);
  details.extension = {cardId:id,deckId:details.deckId,text:'原卡 '+id};
  details.parentEventId='annotation-not-a-typed-reference';
  source.query("UPDATE hist.review_log SET details=? WHERE event_id=?").run(JSON.stringify(details),eventId);
  const current=source.query('SELECT state FROM review_cards WHERE node_id=?').get(id).state;
  const raw=JSON.stringify({cardId:id,revlog:{cardId:id},deckId:details.deckId,anki:{cardId:id}});
  const ins=source.query('INSERT INTO hist.review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details) VALUES(?,?,?,2,?,?,?,?)');
  ins.run('anki:historical1',id,0,'anki:historical','null','null',raw);
  ins.run('custom:historical2',id,2,'custom:1',raw,'[42]',raw);
  ins.run('custom:historical3',id,3,op.algorithmVersion,'bad-json','null','{"unmapped":"cardId"}');
  const opaque=JSON.stringify({cardId:id,deckId:details.deckId,revlog:{cardId:id},other:42});
  ins.run('custom:historical4',id,4,op.algorithmVersion,opaque,raw,opaque);
  const target=f.open('target');
  const report=mergeLibraryIntoRepository(target,source.dataDir,'测试');
  assert.equal(report.reviews,5);
  const logs=reviews(target);
  const [anki,unknown,malformed,unrecognized,real]=logs;
  assert.equal(unrecognized.beforeState,opaque);
  assert.equal(unrecognized.afterState,raw);
  assert.equal(unrecognized.details,opaque);
  const card=target.query('SELECT state,review_deck_id FROM review_cards WHERE node_id=?').get(real.nodeId);
  assert.deepEqual(JSON.parse(card.state),{...JSON.parse(current),cardId:real.nodeId});
  assert.notEqual(card.review_deck_id,details.deckId);
  for(const key of ['afterState','beforeState']) assert.deepEqual(JSON.parse(real[key]),{...JSON.parse(op[key]),cardId:real.nodeId});
  assert.deepEqual(JSON.parse(real.details),{...details,revlog:{...details.revlog,cardId:real.nodeId},deckId:card.review_deck_id});
  assert.equal(anki.reviewedAt,0);
  assert.equal(anki.details,raw);
  assert.equal(anki.beforeState,'null');
  assert.equal(unknown.details,raw);
  assert.equal(unknown.beforeState,raw);
  assert.equal(unknown.afterState,'[42]');
  assert.equal(malformed.beforeState,'bad-json');
  assert.equal(malformed.afterState,'null');
  assert.equal(malformed.details,'{"unmapped":"cardId"}');
  assert.equal(JSON.parse(reviews(source)[0].afterState).cardId,id);
});

test('已建索引的旧对端与游标新对端均见增量，重放幂等，游标及日志跨重启保留', async t=>{
  const f=fixture(t), source=f.open('source'), target=f.open('target');
  await grade(source);
  const index=createEventIndexReader(target);
  const initial=index.digest(false);
  const targetIndex=syncOpIndexId(target);
  const cursor=maxSyncOpSeq(target);
  assert.deepEqual(index.ids(false),[]);
  mergeLibraryIntoRepository(target,source.dataDir,'合并');
  const page=syncOpWindow(target,cursor,10,true);
  const [op]=reviews(target,cursor);
  assert.equal(page.more,false);
  assert.ok(page.nextSeq>cursor);
  assert.notEqual(index.digest(false),initial);
  assert.ok(index.ids(false).includes(op.id));
  assert.ok(collectSyncIds(target,false).includes(op.id));
  const peer=f.open('peer');
  const folder=peer.ensureDefaultFolder();
  const node=target.getNode(op.nodeId);
  peer.writeSyncedNode({...node,folderId:folder,parentId:folder},null);
  const study=await StudyService.create(peer);
  study.register(node.id);
  study.setEnabled(node.id,true);
  const first=applySyncOps(peer,[op]);
  assert.equal(first.applied,1);
  assert.equal(first.deferred,0);
  assert.deepEqual(first.conflicts,[]);
  writeSyncOpCursor(peer,'other',targetIndex,page.nextSeq);
  const high=maxSyncOpSeq(peer);
  const second=applySyncOps(peer,[op]);
  assert.equal(second.skipped,1);
  assert.equal(maxSyncOpSeq(peer),high);
  assert.deepEqual(reviews(peer),[op]);
  f.close(target);
  f.close(peer);
  const reopened=f.open('target'), other=f.open('peer');
  assert.equal(syncOpIndexId(reopened),targetIndex);
  assert.equal(readSyncOpCursor(other,'other',targetIndex),page.nextSeq);
  assert.deepEqual(syncOpWindow(reopened,page.nextSeq,20,true).ids,[]);
  assert.deepEqual(reviews(other),[op]);
  assert.equal(applySyncOps(other,[op]).skipped,1);
  assert.equal(maxSyncOpSeq(other),high);
});

test('已撤销的实评保留墓碑；同事件抵达已同步对端时只推进一次', async t=>{
  const f=fixture(t), source=f.open('source');
  const {id,service,eventId,sessionId}=await grade(source);
  const [live]=reviews(source);
  service.undo(eventId,sessionId);
  const [undone]=reviews(source);
  assert.ok(undone.undoneAt>0);
  const path=join(f.dir,'stage');
  assert.equal(exportSelectedCardsToDirectory(source,[id],path).reviews,1);
  const stage=f.open('stage'),target=f.open('target');
  assert.deepEqual(reviews(stage),[undone]);
  mergeLibraryIntoRepository(target,path,'合并');
  const [after]=reviews(target);
  assert.equal(after.undoneAt,undone.undoneAt);
  assert.notEqual(after.id,eventId);
  assert.equal(target.query('SELECT count(*) AS n FROM hist.review_log_node_rollup WHERE cnt>0').get().n,0);
  const peer=f.open('peer'), folder=peer.ensureDefaultFolder();
  peer.writeSyncedNode({...source.getNode(id),folderId:folder,parentId:folder},null);
  const other=await StudyService.create(peer);
  other.register(id);
  other.setEnabled(id,true);
  assert.equal(applySyncOps(peer,[live]).applied,1);
  const before=maxSyncOpSeq(peer);
  assert.equal(applySyncOps(peer,reviews(stage)).applied,1);
  assert.deepEqual(reviews(peer,before),[undone]);
  const high=maxSyncOpSeq(peer);
  assert.equal(applySyncOps(peer,[undone]).skipped,1);
  assert.equal(maxSyncOpSeq(peer),high);
});

test('旧版主库内嵌日志不依赖派生指标，未带增量索引也可合入并重建统计',async t=>{
  const f=fixture(t), source=f.open('source');
  const {id}=await grade(source);
  const payload=source.query('SELECT before_stage,last_interval,duration_ms FROM hist.review_log WHERE node_id=?').get(id);
  source.db.exec('CREATE TABLE main.review_log AS SELECT event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details,undone_at FROM hist.review_log');
  f.close(source);
  const legacy=join(f.dir,'legacy');
  mkdirSync(legacy);
  copyFileSync(join(f.dir,'source','library.sqlite'),join(legacy,'library.sqlite'));
  const target=f.open('target');
  const report=mergeLibraryIntoRepository(target,legacy,'旧主库');
  assert.equal(report.reviews,1);
  assert.equal(reviews(target).length,1);
  assert.deepEqual(target.query('SELECT before_stage,last_interval,duration_ms FROM hist.review_log').get(),payload);
});

for(const mode of ['stage','merge'])test('第二次增量登记失败时前一张卡、历史、事件也一同回滚，重试各写一份：'+mode,async t=>{
  const f=fixture(t), source=f.open('source');
  const {id}=await grade(source);
  const second=await grade(source,'第二份评分');
  let target=f.open('target');
  const path=target.dataDir;
  target.db.exec("CREATE TRIGGER reject_review BEFORE INSERT ON main.sync_op_stream WHEN NEW.kind='review' AND EXISTS(SELECT 1 FROM sync_op_stream WHERE kind='review') BEGIN SELECT RAISE(ABORT,'delta rejected'); END");
  const copy=()=>mode==='stage'?exportSelectedCardsToDirectory(source,[id,second.id],path):mergeLibraryIntoRepository(target,source.dataDir,'合并');
  if(mode==='stage')f.close(target);
  assert.throws(copy,/delta rejected/);
  if(mode==='stage')target=f.open('target');
  assert.equal(target.query("SELECT count(*) n FROM nodes WHERE kind<>'folder'").get().n,0);
  assert.equal(target.query('SELECT count(*) n FROM hist.review_log').get().n,0);
  assert.equal(target.query('SELECT count(*) n FROM main.sync_op_stream').get().n,0);
  assert.equal(target.query('SELECT count(*) n FROM hist.review_log_node_rollup').get().n,0);
  assert.equal(reviews(source).length,2);
  target.db.exec('DROP TRIGGER reject_review');
  if(mode==='stage')f.close(target);
  assert.equal(copy().reviews,2);
  if(mode==='stage')target=f.open('target');
  assert.equal(reviews(target).length,2);
  assert.equal(target.query('PRAGMA foreign_key_check').get(),undefined);
});

async function withWorker(directory, use) {
  const worker = new Worker(join(__dirname, '..', 'dist', 'worker.cjs'), {
    workerData: {libraryDir:directory, trashDir:directory+'-trash', locale:'en'},
  });
  const client = new DatabaseClient(worker, () => {});
  try {
    await client.ready;
    return await use(client);
  } finally {
    await client.close();
  }
}

test('真实 Worker 走导出、合并和两代同步请求，冷启动续读不漏不重', async t=>{
  const f=fixture(t), source=f.open('source'),target=f.open('target');
  const {id,eventId}=await grade(source);
  const [initial]=reviews(source);
  target.setSetting('seedLibraryV2',true);
  const sourceDir=source.dataDir,targetDir=target.dataDir,stageDir=join(f.dir,'stage');
  f.close(target); f.close(source);
  await withWorker(sourceDir,async client=>{
    const report=await client.request('exportCardsStage',{ids:[id],targetLibraryDir:stageDir});
    assert.equal(report.reviews,1);
  });
  await withWorker(stageDir,async client=>{
    const page=await client.request('syncOpsStream',{sinceSeq:0,limit:16,studyChanges:1});
    assert.deepEqual(page.ops.filter(op=>op.kind==='fsrs'),[initial]);
    assert.ok((await client.request('syncIdsAll',{studyChanges:0})).includes(eventId));
  });
  const page=await withWorker(targetDir,async client=>{
    const indexId=await client.request('syncOpIndex',{});
    const sinceSeq=await client.request('syncOpsStreamMax');
    const prior=await client.request('syncIdsAll',{studyChanges:0,digestOnly:true});
    assert.deepEqual(await client.request('syncIdsAll',{studyChanges:0}),[]);
    const report=await client.request('mergeLibrary',{sourceLibraryDir:stageDir,libraryName:'测试'});
    assert.equal(report.reviews,1);
    const page=await client.request('syncOpsStream',{sinceSeq,indexId,limit:12,studyChanges:1});
    const ops=page.ops.filter(op=>op.kind==='fsrs');
    assert.equal(ops.length,1);
    assert.notEqual(ops[0].id,eventId);
    assert.notEqual(ops[0].nodeId,id);
    assert.equal(ops[0].reviewedAt,initial.reviewedAt);
    assert.equal(JSON.parse(ops[0].afterState).cardId,ops[0].nodeId);
    assert.equal(page.indexId,indexId);
    assert.equal(page.more,false);
    assert.ok(page.nextSeq>sinceSeq);
    assert.notDeepEqual(await client.request('syncIdsAll',{studyChanges:0,digestOnly:true}),prior);
    const ids=await client.request('syncIdsAll',{studyChanges:0});
    assert.ok(ids.includes(ops[0].id));
    assert.deepEqual(await client.request('syncOps',{ids:[ops[0].id]}),ops);
    return page;
  });
  await withWorker(targetDir,async client=>{
    assert.equal(await client.request('syncOpIndex',{}),page.indexId);
    const after=await client.request('syncOpsStream',{sinceSeq:page.nextSeq,indexId:page.indexId,limit:10,studyChanges:1});
    assert.deepEqual(after.ops,[]);
    assert.equal(after.nextSeq,page.nextSeq);
    assert.equal(after.more,false);
    const again=await client.request('syncOpsStream',{sinceSeq:0,indexId:page.indexId,limit:12,studyChanges:1});
    assert.deepEqual(again,page);
  });
});

test('乱序写入的多页旧日志无需源流索引；按卡时间正序转移，续读无漏项和重复',async t=>{
  const f=fixture(t), source=f.open('source');
  const {id,eventId}=await grade(source);
  const total=513;
  const ins=source.query("INSERT INTO hist.review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details,undone_at) VALUES(?,?,?,3,'anki:historical','null','null',?,?)");
  source.transaction(()=>{
    for(let i=total;i>=1;i--) ins.run('anki:legacy:'+i,id,i,JSON.stringify({anki:{id:i}}),i%10===0?i+500:null);
  });
  assert.equal(reviews(source).length,1);
  const stageDir=join(f.dir,'stage');
  assert.equal(exportSelectedCardsToDirectory(source,[id],stageDir).reviews,total+1);
  const target=f.open('target');
  assert.equal(mergeLibraryIntoRepository(target,stageDir,'多页').reviews,total+1);
  for(const db of [f.open('stage'),target]){
    const seen=new Set();
    const timeline=db.query("SELECT event_id FROM hist.study_operations WHERE kind='schedule' AND session_id='sync-schedule-v1'");
    const schedules=new Set(Array.from(timeline.iterate(),r=>r.event_id));
    assert.ok(schedules.size<=1);
    let cursor=0;
    while(true){
      const {ids,nextSeq,more}=syncOpWindow(db,cursor,17,true);
      assert.ok(nextSeq>cursor);
      assert.ok(ids.length>0 && ids.length<=17);
      const ops=collectSyncOps(db,ids);
      assert.equal(ops.length,ids.length);
      for(const op of ops){
        if(op.kind==='schedule'){
          assert.ok(schedules.delete(op.id));
          continue;
        }
        assert.equal(op.kind,'fsrs');
        assert.ok(!seen.has(op.id));
        seen.add(op.id);
        const serial=seen.size;
        if(serial<=total){
          assert.equal(op.reviewedAt,serial);
          assert.equal(op.undoneAt,serial%10===0?serial+500:null);
          assert.deepEqual(JSON.parse(op.details),{anki:{id:serial}});
          assert.equal(op.algorithmVersion,'anki:historical');
          assert.equal(op.id==='anki:legacy:'+serial,db!==target);
        }else{
          assert.equal(op.id===eventId,db!==target);
        }
      }
      cursor=nextSeq;
      if(!more)break;
    }
    assert.equal(schedules.size,0);
    assert.equal(seen.size,total+1);
    assert.equal(cursor,maxSyncOpSeq(db));
    assert.deepEqual(syncOpWindow(db,cursor,17,true),{ids:[],nextSeq:cursor,more:false});
    assert.equal(db.query('PRAGMA foreign_key_check').get(),undefined);
  }
});

test('外层移动收据未提交时，内层合并历史与同步序号一起回滚',async t=>{
  const f=fixture(t), source=f.open('source'), target=f.open('target');
  await grade(source);
  const {eventId}=await grade(target,'保留的目标评分');
  const high=maxSyncOpSeq(target);
  function merge(){return mergeLibraryIntoRepository(target,source.dataDir,'移动');}
  assert.throws(()=>target.transaction(()=>{
    assert.equal(merge().reviews,1);
    assert.equal(reviews(target,high).length,1);
    throw Error('receipt not committed');
  }),/receipt not committed/);
  assert.equal(maxSyncOpSeq(target),high);
  assert.deepEqual(reviews(target).map(row=>row.id),[eventId]);
  assert.equal(target.query('SELECT count(*) n FROM hist.review_log').get().n,1);
  assert.equal(target.transaction(merge).reviews,1);
  assert.equal(reviews(target,high).length,1);
  assert.equal(target.query('SELECT count(*) n FROM hist.review_log').get().n,2);
});

test('移动实评卡在目标提交后清理失败，重启重试只复用一份日志与事件', async t=>{
  const f=fixture(t),source=f.open('source');
  const {id,eventId}=await grade(source);
  const sourceDir=source.dataDir,targetDir=join(f.dir,'target');
  const route={id:'from',sharedId:'test-source',libraryDir:sourceDir,
    destination:{id:'to',sharedId:'test-target',libraryDir:targetDir}};
  source.db.exec("CREATE TRIGGER review_busy BEFORE DELETE ON nodes WHEN old.kind='cloze' BEGIN SELECT RAISE(ABORT,'review cleanup busy'); END");
  f.close(source);
  const move=attempt=>withWorker(sourceDir,async client=>{
    const stageDir=join(f.dir,'stage-'+attempt);
    const staged=await client.request('exportCardsStage',{ids:[id],source:route,targetLibraryDir:stageDir});
    assert.equal(staged.reviews,1);
    assert.ok(staged.move);
    return client.request('mergeIntoTargetLibrary',{
      sourceLibraryDir:stageDir,targetLibraryDir:targetDir,libraryName:'实评',move:staged.move,
    });
  });
  await assert.rejects(move(1),/review cleanup busy/);
  const pending=f.open('source'),committed=f.open('target');
  assert.deepEqual(reviews(pending).map(op=>op.id),[eventId]);
  const ops=reviews(committed), high=maxSyncOpSeq(committed);
  assert.equal(ops.length,1);
  assert.notEqual(ops[0].id,eventId);
  assert.equal(committed.query("SELECT count(*) n FROM settings WHERE key GLOB 'moveReceipt:*'").get().n,1);
  pending.db.exec('DROP TRIGGER review_busy');
  f.close(pending);
  f.close(committed);
  const report=await move(2);
  assert.equal(report.removed,1);
  assert.equal(report.reviews,1);
  const old=f.open('source'),current=f.open('target');
  assert.equal(old.query('SELECT count(*) n FROM hist.review_log WHERE node_id=?').get(id).n,0);
  assert.deepEqual(reviews(old),[]);
  assert.equal(current.query('SELECT count(*) n FROM hist.review_log').get().n,1);
  assert.equal(current.query("SELECT count(*) n FROM sync_op_stream WHERE kind='review'").get().n,1);
  assert.deepEqual(reviews(current),ops);
  assert.equal(maxSyncOpSeq(current),high);
  assert.deepEqual(reviews(current,high),[]);
  for(const db of [old,current]){
    assert.equal(db.query("SELECT count(*) n FROM settings WHERE key GLOB 'movePending:*' OR key GLOB 'moveReceipt:*'").get().n,0);
    assert.equal(db.query('PRAGMA foreign_key_check').get(),undefined);
  }
});

test('父卡重来与所选子卡保留共同撤销引用；重复合入分属不同容器，重启不混用',async t=>{
  const f=fixture(t), source=f.open('source'), target=f.open('target');
  const folder=source.create({kind:'folder',title:'联动牌组'}).node;
  const parent=source.create({kind:'cloze',title:'父题',parentId:folder.id,content:'问',answer:'答'}).node;
  const child=new CardRelations(source).createChild(parent.id,'子题').node;
  source.save({id:child.id,revision:child.revision,content:'问',answer:'答'});
  let now=Date.UTC(2025,6,8,6);
  const service=await StudyService.create(source,()=>now);
  new CardDependencies(source).setOverride(parent.id,child.id,'require');
  const config=service.config();
  await service.saveConfig({...config,settings:{...config.settings,enableShortTerm:false,masteryReps:1,buryNew:false,buryReview:false,buryLearning:false}});
  for(const card of [parent,child])service.setEnabled(card.id,true);
  const submit=(s,rating)=>service.grade({sessionId:s.sessionId,token:s.item.token,revision:s.item.revision,rating});
  const a=service.start();
  assert.equal(a.item.id,child.id);
  submit(a,4);
  const b=service.snapshot();
  assert.equal(b.item.id,parent.id);
  submit(b,3);
  now=source.query('SELECT due_at FROM review_cards WHERE node_id=?').get(parent.id).due_at;
  const c=service.start();
  assert.equal(c.item.id,parent.id);
  const input={sessionId:c.sessionId,token:c.item.token,revision:c.item.revision};
  const [selected]=service.againDependents(input);
  assert.equal(selected.id,child.id);
  service.grade({...input,rating:1,againChildren:[{id:selected.id,revision:selected.revision}]});
  service.undo(input.token);
  const before=reviews(source);
  assert.equal(before.length,4);
  assert.equal(before.filter(op=>op.undoneAt===now).length,2);
  const stageDir=join(f.dir,'stage');
  assert.equal(exportSelectedCardsToDirectory(source,[parent.id,child.id],stageDir).reviews,4);
  assert.deepEqual(reviews(f.open('stage')),before.toSorted((a,b)=>a.nodeId===b.nodeId?a.reviewedAt-b.reviewedAt:a.nodeId<b.nodeId?-1:1));
  const ids=new Set();
  for(let n=0;n<2;n++){
    const cursor=maxSyncOpSeq(target);
    const report=mergeLibraryIntoRepository(target,stageDir,'联动');
    assert.equal(report.reviews,4);
    const batch=reviews(target,cursor);
    assert.equal(batch.length,4);
    assert.equal(batch.filter(op=>op.undoneAt===now).length,2);
    const again=batch.find(op=>op.undoneAt===now && target.getNode(op.nodeId).title.startsWith('父题'));
    const dependent=batch.find(op=>op.undoneAt===now && target.getNode(op.nodeId).title.startsWith('子题'));
    assert.ok(again && dependent);
    assert.equal(JSON.parse(dependent.details).parentEventId,again.id);
    assert.notEqual(again.id,input.token);
    const key=JSON.stringify(['kasaneri:transfer:event',report.folderId,input.token]);
    assert.equal(again.id,'ml_'+createHash('sha256').update(key).digest('hex').slice(0,32));
    for(const op of batch){
      assert.match(op.id,/^ml_[a-f0-9]{32}$/);
      assert.ok(!ids.has(op.id));
      ids.add(op.id);
    }
  }
  f.close(target);
  const reopened=f.open('target');
  assert.deepEqual(new Set(reviews(reopened).map(op=>op.id)),ids);
  assert.equal(ids.size,8);
});

test('空、空白、空字符、缺失事件编号均中止整个转移，不能截断错配或留下半次导入',async t=>{
  const f=fixture(t), source=f.open('source'), target=f.open('target');
  const {id}=await grade(source);
  const repair=source.query('UPDATE hist.review_log SET event_id=? WHERE node_id=?');
  for(const [n,bad] of ['', '   ', 'two:parts\0bad', null].entries()){
    repair.run(bad,id);
    const error=/资料库文件结构损坏|Corrupted library package structure/;
    const stage=join(f.dir,'stage-'+n);
    assert.throws(()=>exportSelectedCardsToDirectory(source,[id],stage),error);
    assert.throws(()=>mergeLibraryIntoRepository(target,source.dataDir,'错误数据'),error);
    for(const db of [target,f.open('stage-'+n)]){
      assert.equal(db.query("SELECT count(*) n FROM nodes WHERE kind<>'folder'").get().n,0);
      assert.equal(db.query('SELECT count(*) n FROM hist.review_log').get().n,0);
      assert.equal(maxSyncOpSeq(db),0);
    }
  }
});
