/** V48 两端等待参数不同，验证首建、首次制卡、暂停、重置和事务重放。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { mkdtempSync, rmSync } = require('node:fs');
const { openLibraryV48, StudyService, ContentJournal, applySyncOps, replayPendingSyncOps, collectSyncOps } =
  require('../dist/storage-test.cjs');

async function setup(t) {
  const dir=mkdtempSync(join(tmpdir(),'todo-start-sync-'));
  let now=Date.now()-7*86400000;
  const peers=[];
  t.after(()=>{for(const p of peers)p.db.close();rmSync(dir,{recursive:true,force:true});});
  for (const days of [3,9]){
    const {repository:db}=await openLibraryV48(join(dir,''+days),join(dir,'backups'),now);
    const s=await StudyService.create(db,()=>now);
    const cfg=s.config();
    await s.saveConfig({...cfg,settings:{...cfg.settings,
      readingInitialDays:days+1,readingLaterDays:days+2,newCardSortBaseDays:days+3,readingPendingDays:days,
      newCardWaitDays:days,dayStartHour:days}});
    const journal=new ContentJournal(db);
    const state=id=>({
      row:db.query('SELECT due_at,interval_ms,enabled,reps,last_read_at FROM reading_state WHERE node_id=?').get(id),
      origin:db.getSetting('todoOrigin:'+id),pending:db.getSetting('readingPendingGrade:'+id),
    });
    peers.push({db,s,journal,state});
  }
  const [a,b]=peers;
  const folder=a.db.create({kind:'folder',title:'合成'}).node.id;
  await a.s.hierarchyChanged();
  const make=(kind='topic',parentId=folder)=>{
    const id=a.db.create({kind,parentId,title:'合成',content:'题',answer:kind==='cloze'?'答':''}).node.id;
    a.s.register(id);
    return id;
  };
  const send=async(versions=a.journal.captureDirty())=>{
    b.journal.receive(versions);
    const out=b.journal.applyPending();
    for(const {nodeId,result} of out) if(result.status==='applied') b.s.register(nodeId);
    await b.s.hierarchyChanged();
    return out;
  };
  const ops=id=>collectSyncOps(a.db,a.db.query("SELECT event_id FROM study_operations WHERE node_id=? AND session_id='sync-schedule-v1' ORDER BY rowid")
     .all(id).map(row=>row.event_id));
  return {a,b,send,make,ops,tick:()=>now+=1000};
}

test('首建原始快照绑定正文，不采用对端参数，旧端缺失不伪造来源',async t=>{
  const {a,b,send,make}=await setup(t);
  const id=make(), legacy=make();
  const versions=a.journal.captureDirty();
  const bad=structuredClone(versions);
  bad.find(v=>v.nodeId===id).value.todoStart.origin.read++;
  assert.throws(()=>b.journal.receive(bad));
  delete versions.find(v=>v.nodeId===legacy).value.todoStart;
  await send(versions);
  assert.equal(a.state(id).origin.pending,3);
  assert.deepEqual(b.state(id),a.state(id));
  assert.equal(b.state(legacy).origin??null,null);
  assert.equal(b.db.getSetting('todoStartUnavailable:'+legacy),true);
  const before=b.state(id);
  await send(versions);
  assert.deepEqual(b.state(id),before);
});

test('首次制卡待评价、追加、按序撤销及事件重发',async t=>{
  const {a,b,send,make,ops,tick}=await setup(t);
  const id=make();
  await send();
  const before=b.state(id);
  const child=make('cloze',id);
  tick();
  assert.equal(a.s.recordDirectExcerpt(id,child),true);
  const more=make('topic',id);
  tick();
  assert.equal(a.s.recordDirectExcerpt(id,more),false);
  await send();
  const start=ops(id);
  assert.equal(start.length,1);
  applySyncOps(b.db,start);
  assert.equal(b.state(id).pending.intervalMs,3*86400000);
  assert.deepEqual(b.state(id),a.state(id));
  applySyncOps(b.db,start);
  assert.deepEqual(b.state(id),a.state(id));
  a.s.undoDirectExcerpt(more);
  tick();
  a.s.undoDirectExcerpt(child);
  assert.equal(ops(id).length,2);
  applySyncOps(b.db,ops(id));
  assert.deepEqual(b.state(id),before);
  applySyncOps(b.db,start);
  assert.deepEqual(b.state(id),before);
});

test('排程先于正文进入暂存，重放后评价解除待评价',async t=>{
  const {a,b,send,make,ops,tick}=await setup(t);
  const id=make('material'), child=make('cloze',id);
  tick();
  a.s.recordDirectExcerpt(id,child);
  assert.equal(applySyncOps(b.db,ops(id)).deferred,1);
  await send();
  replayPendingSyncOps(b.db);
  assert.deepEqual(b.state(id),a.state(id));
  tick();
  const event=a.s.gradeTreeReading({id,action:'read'});
  applySyncOps(b.db,collectSyncOps(a.db,[event]));
  assert.equal(b.state(id).pending??null,null);
  assert.deepEqual(b.state(id),a.state(id));
});

test('接收端已有新评价，迟到的制卡事实不能覆盖',async t=>{
  const {a,b,make,send,tick,ops}=await setup(t);
  const id=make();
  await send();
  tick();
  a.s.recordDirectExcerpt(id,make('cloze',id));
  tick();
  b.s.gradeTreeReading({id,action:'later'});
  const local=b.state(id);
  assert.equal(applySyncOps(b.db,ops(id)).conflicts.length,1);
  assert.deepEqual(b.state(id),local);
});

test('复习暂停与待办重置使用各自发生时生效的参数快照',async t=>{
  const {a,b,make,send,tick,ops}=await setup(t);
  const id=make('cloze');
  await send();
  a.s.setPriority(id,9);
  b.s.setPriority(id,9);
  tick();
  a.s.setEnabled(id,true);
  applySyncOps(b.db,ops(id));
  const cfg=a.s.config();
  await a.s.saveConfig({...cfg,settings:{...cfg.settings,readingPendingDays:7}});
  tick();
  a.s.setEnabled(id,false);
  applySyncOps(b.db,ops(id));
  assert.equal(b.state(id).origin.paused,true);
  assert.equal(b.state(id).origin.pending,7);
  assert.deepEqual(b.state(id),a.state(id));
  await a.s.saveConfig({...cfg,settings:{...cfg.settings,readingPendingDays:12}});
  tick();
  a.s.resetTodo(id);
  assert.equal(applySyncOps(b.db,ops(id)).conflicts.length,0);
  assert.equal(a.db.getNode(id).priority,9);
  assert.equal(b.db.getNode(id).priority,9);
  assert.equal(b.state(id).origin.pending,12);
  assert.deepEqual(b.state(id),a.state(id));
});


test('先收到撤销后收到首摘要拒绝复活',async t=>{
  const {a,b,make,send,tick,ops}=await setup(t);
  const id=make(),child=make('cloze',id);
  await send();
  const prior=b.state(id);
  tick();a.s.recordDirectExcerpt(id,child);
  tick();a.s.undoDirectExcerpt(child);
  const [first,undo]=ops(id);
  applySyncOps(b.db,[undo]);
  applySyncOps(b.db,[first]);
  assert.deepEqual(b.state(id),prior);
});

test('已同步的待评价在评价和撤销评价后恢复相同快照',async t=>{
  const {a,b,make,send,tick,ops}=await setup(t);
  const id=make(),child=make('material',id);
  await send();
  tick();a.s.recordDirectExcerpt(id,child);
  applySyncOps(b.db,ops(id));
  const prior=b.state(id);
  tick();const event=a.s.gradeTreeReading({id,action:'read'});
  applySyncOps(b.db,collectSyncOps(a.db,[event]));
  assert.equal(b.state(id).pending??null,null);
  tick();a.s.undo(event);
  applySyncOps(b.db,[...collectSyncOps(a.db,[event]),...ops(id)]);
  assert.deepEqual(a.state(id),prior);
  assert.deepEqual(b.state(id),prior);
});

test('清除算法数据后不保留正文版本的初始排程，旧版重发不复活',async t=>{
  const {a,b,make,send,tick}=await setup(t);
  const id=make();
  const versions=a.journal.captureDirty();
  await send(versions);
  const before=b.db.query('SELECT version_id,value FROM sync_content_versions WHERE node_id=?').get(id);
  assert.ok(JSON.parse(before.value).todoStart);
  tick();b.s.clearMemoryHistory(id);
  const cleared=b.state(id);
  await send(versions);
  const after=b.db.query('SELECT version_id,value FROM sync_content_versions WHERE node_id=?').get(id);
  assert.equal(after.version_id,before.version_id);
  assert.equal(JSON.parse(after.value).todoStart,undefined);
  assert.equal(b.db.getSetting('todoStart:'+id)??null,null);
  assert.deepEqual(b.state(id),cleared);
});
