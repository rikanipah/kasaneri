// ===== 1.9 同步引擎测试：两端 op 交换后状态收敛、幂等、撤销跳过 =====
const {test}=require('node:test');
const {once}=require('node:events');
const assert=require('node:assert/strict');
const {mkdtempSync,mkdirSync}=require('node:fs'),os=require('node:os');
const {join,resolve}=require('node:path');
const {Repository,StudyService,collectSyncIds,collectSyncOps,applySyncOps,replayPendingSyncOps,resolveSyncConflict,applySyncDecisions,collectSyncDecisions,syncDecisionFor,isObsoleteConflict,DEFAULT_SETTINGS,createSyncHttpServer,createSyncRequestVerifier,syncPeerPost}=require('../dist/storage-test.cjs');
// 单测断言的是精确到期时间，这里关掉学习步抖动
DEFAULT_SETTINGS.learningStepFuzz=false;DEFAULT_SETTINGS.reviewFuzz=false;

function repo(){return new Repository(mkdtempSync(join(os.tmpdir(),'sync-')));}
function create(db,service,parentId,kind='cloze',title='题目',content='问题',answer='答案'){
 const node=db.create({parentId,kind,title}).node;db.save({id:node.id,revision:0,content,answer:kind==='cloze'?answer:''});service.register(node.id);if(kind==='cloze')service.setEnabled(node.id,true);return node;
}
test('ops converge two repos; apply is idempotent; undone ops are skipped',async()=>{
 const a=repo(),b=repo();let now=Date.now()+60000;try{
  // A 端：文件夹 + 条目，评两次分 + 一次被撤销的评分
  const sa=await StudyService.create(a,()=>now),fa=a.create({kind:'folder',title:'牌组'}).node,ca=create(a,sa,fa.id);
  let p=sa.start();
  p=sa.grade({sessionId:p.sessionId,token:p.item.token,revision:p.item.revision,rating:4});
  now=Number(a.query('SELECT due_at FROM review_cards WHERE node_id=?').get(ca.id).due_at);p=sa.refresh();
  p=sa.grade({sessionId:p.sessionId,token:p.item.token,revision:p.item.revision,rating:3});
  now=Number(a.query('SELECT due_at FROM review_cards WHERE node_id=?').get(ca.id).due_at);p=sa.refresh();
  sa.grade({sessionId:p.sessionId,token:p.item.token,revision:p.item.revision,rating:2});sa.undo();
  const ids=collectSyncIds(a),ops=collectSyncOps(a,ids).sort((left,right)=>left.reviewedAt-right.reviewedAt);
  assert.equal(ops.length,3); // 两条有效 + 一条已撤销
  const finalA=a.query('SELECT state,stage,due_at FROM review_cards WHERE node_id=?').get(ca.id);
  const tolerant={clockToleranceMs:365*86400000};
  const deferred=applySyncOps(b,ops,tolerant);
  assert.equal(deferred.deferred,3);
  assert.equal(deferred.applied,0);
  assert.equal(collectSyncIds(b).length,0);
  assert.equal(applySyncOps(b,ops,tolerant).deferred,3);
  assert.equal(b.query("SELECT count(*) n FROM settings WHERE key GLOB 'syncPendingOp:*'").get().n,3);
  // B 端：同一张卡（快照导入模拟，importData 支持显式 id）
  b.importData([
   {id:fa.id,parentId:null,sourceId:null,kind:'folder',title:'牌组',content:'',answer:'',anchor:null,position:0},
   {id:ca.id,parentId:fa.id,sourceId:null,kind:'cloze',title:'题目',content:'问题',answer:'答案',anchor:null,position:1},
  ],'sync-test');
  const sb=await StudyService.create(b,()=>now);sb.setEnabled(ca.id,true);
  // 该用例模拟时间推进（op 的 reviewedAt 落在未来），放宽时钟容忍度以聚焦收敛逻辑
  const result=replayPendingSyncOps(b,tolerant);
  // 三条都落库（幂等插入）；重放更新 2 条，已撤销那条只入库不重放
  assert.equal(result.applied,2);assert.equal(result.skipped,0);
  assert.equal(b.query("SELECT count(*) n FROM settings WHERE key GLOB 'syncPendingOp:*'").get().n,0);
  const logsB=b.query('SELECT event_id,undone_at FROM review_log').all();
  assert.equal(logsB.length,3);assert.equal(logsB.filter(r=>r.undone_at).length,1);
  const finalB=b.query('SELECT state,stage,due_at FROM review_cards WHERE node_id=?').get(ca.id);
  assert.equal(finalB.state,finalA.state);assert.equal(finalB.stage,finalA.stage);assert.equal(finalB.due_at,finalA.due_at);
  // 幂等：再应用一次，全部 skipped
  const again=applySyncOps(b,ops,tolerant);
  assert.equal(again.applied,0);assert.equal(again.skipped,3);
  // 1.30 时钟保护：默认容忍 2 分钟，来自"未来"的 op 只入库不重放
  const cloned={...ops[1],id:'future-op-0001',reviewedAt:Date.now()+3600*1000};
  const guarded=applySyncOps(b,[cloned],{clockToleranceMs:120000});
  assert.equal(guarded.applied,0,'未来 op 不应被重放');
  // 反向：A 应用 B 的 op（应为 0 新增）
  const back=applySyncOps(a,collectSyncOps(b,collectSyncIds(b)),tolerant);
  assert.equal(back.applied,0);
  const older={...ops[0],id:'offline-conflict-0001',rating:1};
  const conflict=applySyncOps(b,[older],tolerant).conflicts[0];
  assert.equal(conflict.incoming.rating,1);
  assert.equal(conflict.local.rating,3);
  assert.equal(conflict.reason,'older');
  assert.equal(conflict.localState.lastReviewAt,JSON.parse(finalB.state).lastReviewAt);
  assert.equal(b.query('SELECT state FROM review_cards WHERE node_id=?').get(ca.id).state,finalB.state);
  const newAt=ops[1].reviewedAt+1000;
  const divergent={...ops[0],id:'offline-conflict-0002',rating:4,reviewedAt:newAt,
   afterState:JSON.stringify({...JSON.parse(ops[0].afterState),lastReviewAt:new Date(newAt).toISOString()})};
  const divergence=applySyncOps(b,[divergent],tolerant).conflicts[0];
  assert.equal(divergence.reason,'diverged');
  assert.equal(divergence.incoming.rating,4);
  assert.equal(divergence.local.rating,3);
  const reviewFile='2026-11-11T00-00-00-000Z_01234567890123456789.json';
  const chosen=resolveSyncConflict(b,reviewFile,divergence,'local');
  assert.equal(chosen.operationId,ops[1].id);
  assert.deepEqual(resolveSyncConflict(b,reviewFile,divergence,'local'),chosen);
  assert.throws(()=>resolveSyncConflict(b,reviewFile,divergence,'incoming'),/已经选择过/);
  assert.equal(b.query('SELECT state FROM review_cards WHERE node_id=?').get(ca.id).state,finalB.state);
  assert.equal(collectSyncOps(b,[divergent.id,ops[1].id]).length,2);
  const otherSide=applySyncOps(a,[divergent],tolerant).conflicts[0];
  const shared=collectSyncDecisions(b);
  assert.equal(shared.length,1);
  assert.deepEqual(applySyncDecisions(a,shared),{applied:1,errors:[]});
  assert.deepEqual(applySyncDecisions(a,shared),{applied:0,errors:[]});
  assert.equal(syncDecisionFor(a,otherSide).operationId,chosen.operationId);
  assert.equal(syncDecisionFor(a,{...otherSide,local:otherSide.incoming,incoming:otherSide.local}).choice,'incoming');
  assert.equal(a.query('SELECT state FROM review_cards WHERE node_id=?').get(ca.id).state,finalB.state);
  const disputed=applySyncDecisions(a,[{...shared[0],operationId:divergent.id}]);
  assert.equal(disputed.applied,0);
  assert.match(disputed.errors[0],/两端选择不同/);
  assert.equal(a.query("SELECT count(*) n FROM settings WHERE key GLOB 'syncDecisionDispute:*'").get().n,1);
  assert.equal(a.query('SELECT state FROM review_cards WHERE node_id=?').get(ca.id).state,finalB.state);
  const reselected=resolveSyncConflict(a,reviewFile,otherSide,'incoming');
  assert.equal(reselected.operationId,divergent.id);
  const revised=collectSyncDecisions(a);
  assert.equal(revised[0].round,1);
  assert.deepEqual(applySyncDecisions(b,revised),{applied:1,errors:[]});
  assert.deepEqual(applySyncDecisions(a,shared),{applied:0,errors:[]});
  assert.equal(b.query('SELECT state FROM review_cards WHERE node_id=?').get(ca.id).state,divergent.afterState);
  assert.equal(a.query("SELECT count(*) n FROM settings WHERE key GLOB 'syncDecisionDispute:*'").get().n,1);
  const material=create(b,sb,fa.id,'material');
  const reading=sb.start(null,'reading');
  assert.equal(reading.item.id,material.id);
  sb.grade({sessionId:reading.sessionId,token:reading.item.token,revision:reading.item.revision,action:'later'});
  const local=collectSyncOps(b,[reading.item.token])[0];
  const remoteAt=local.reviewedAt+1000;
  const push=applySyncOps(b,[{...local,id:'offline-push-0001',action:'read',reviewedAt:remoteAt,
   afterState:JSON.stringify({...JSON.parse(local.afterState),last_read_at:remoteAt})}],tolerant).conflicts[0];
  assert.equal(push.reason,'diverged');
  assert.equal(push.local.action,'later');
  assert.equal(push.incoming.action,'read');
  const readingFile='2026-11-11T00-00-00-000Z_01234567890123456780.json';
  const due=JSON.parse(push.incoming.afterState).due_at;
  b.query('UPDATE reading_state SET due_at=? WHERE node_id=?').run(due+1,material.id);
  const stale=applySyncDecisions(b,[{pair:[push.local.id,push.incoming.id],operationId:local.id,at:Date.now()}]);
  assert.match(stale.errors[0],/阅读排程已变化/);
  assert.throws(()=>resolveSyncConflict(b,readingFile,push,'local'),/排程已变化/);
  b.query('UPDATE reading_state SET due_at=? WHERE node_id=?').run(due,material.id);
  assert.equal(resolveSyncConflict(b,readingFile,push,'local').operationId,local.id);
  assert.equal(b.query('SELECT last_read_at FROM reading_state WHERE node_id=?').get(material.id).last_read_at,local.reviewedAt);
 }finally{a.close();b.close();}
});

test('desktop peers exchange queue changes, leech effects and already-synced undo',async()=>{
 const a=repo(),b=repo();let now=Date.now();
 const tolerant={clockToleranceMs:365*86400000};
 const transfer=(from,to)=>{
  const known=new Set(collectSyncIds(to,true));
  const missing=collectSyncIds(from,true).filter(id=>!known.has(id));
  return applySyncOps(to,collectSyncOps(from,missing),tolerant);
 };
 const queue=(db,id)=>({
  ...db.query('SELECT enabled AS review,stage FROM review_cards WHERE node_id=?').get(id),
  ...db.query('SELECT enabled AS push FROM reading_state WHERE node_id=?').get(id),
  leech:!!db.query("SELECT 1 FROM node_tags WHERE node_id=? AND tag='leech'").get(id),
 });
 const answer=(service,p,choice)=>service.grade({sessionId:p.sessionId,token:p.item.token,revision:p.item.revision,...choice});
 try{
  const f=a.create({kind:'folder',title:'牌组'}).node;
  const sa=await StudyService.create(a,()=>now);
  // 本用例验证「复习卡答错 → 重学 + leech + 撤销」，需要天级状态，明确关掉 1.133 起默认启用的短期学习步骤
  const cfgA=sa.config();
  await sa.saveConfig({settings:{...cfgA.settings,enableShortTerm:false},shortcuts:cfgA.shortcuts});
  await sa.saveDeckConfig({folderId:'review-deck:default',overrides:{leechThreshold:1,leechAction:'suspend'}});
  const card=create(a,sa,f.id);
  b.importData([a.getNode(f.id),a.getNode(card.id)],'sync-test');
  const sb=await StudyService.create(b,()=>now);
  const cfgB=sb.config();
  await sb.saveConfig({settings:{...cfgB.settings,enableShortTerm:false},shortcuts:cfgB.shortcuts});
  assert.equal(collectSyncIds(a).length,0);
  assert.equal(collectSyncIds(a,true).length,1);
  assert.equal(transfer(a,b).applied,1);
  assert.deepEqual(queue(a,card.id),queue(b,card.id));

  const first=sa.start(f.id,'cards');
  answer(sa,first,{rating:3});
  assert.equal(transfer(a,b).applied,1);
  assert.deepEqual(queue(a,card.id),queue(b,card.id));
  now=a.query('SELECT due_at FROM review_cards WHERE node_id=?').get(card.id).due_at;
  const second=sa.refresh();
  const oldPush={interval_ms:8*86400000,reps:6,last_read_at:now-86400000};
  for(const db of [a,b])db.query('UPDATE reading_state SET interval_ms=?,reps=?,last_read_at=? WHERE node_id=?')
    .run(oldPush.interval_ms,oldPush.reps,oldPush.last_read_at,card.id);
  const progress=db=>db.query('SELECT interval_ms,reps,last_read_at FROM reading_state WHERE node_id=?').get(card.id);
  answer(sa,second,{rating:1});
  assert.equal(transfer(a,b).applied,1);
  assert.deepEqual(queue(a,card.id),{review:0,stage:2,push:1,leech:true});
  assert.deepEqual({...progress(a)},{interval_ms:0,reps:0,last_read_at:null});
  assert.deepEqual(progress(a),progress(b));
  assert.deepEqual(queue(a,card.id),queue(b,card.id));
  now++;sa.undo(second.item.token);
  assert.equal(transfer(a,b).applied,1);
  assert.equal(b.query('SELECT undone_at FROM review_log WHERE event_id=?').get(second.item.token).undone_at,now);
  assert.deepEqual({...progress(a)},oldPush);
  assert.deepEqual(progress(a),progress(b));
  assert.deepEqual(queue(a,card.id),queue(b,card.id));
  assert.equal(transfer(a,b).applied,0);

  now++;
  const batch=sa.setEnabledBatch([card.id],false);
  assert.equal(transfer(a,b).applied,1);
  assert.deepEqual(queue(a,card.id),queue(b,card.id));
  now++;sa.restoreEnabledBatch(batch);
  assert.equal(transfer(a,b).applied,1);
  assert.deepEqual(queue(a,card.id),queue(b,card.id));

  now++;sa.setEnabled(card.id,false);
  const reading=sa.start(null,'reading');
  answer(sa,reading,{action:'later'});
  assert.equal(transfer(a,b).applied,2);
  now++;sa.undo(reading.item.token);
  assert.equal(transfer(a,b).applied,1);
  assert.equal(b.query('SELECT undone_at FROM reading_log WHERE event_id=?').get(reading.item.token).undone_at,now);
  assert.deepEqual(b.query('SELECT due_at,reps,last_read_at FROM reading_state WHERE node_id=?').get(card.id),
    a.query('SELECT due_at,reps,last_read_at FROM reading_state WHERE node_id=?').get(card.id));

  now++;sb.setPushEnabled(card.id,false);
  assert.equal(transfer(b,a).applied,1);
  assert.deepEqual(queue(a,card.id),queue(b,card.id));
 }finally{a.close();b.close();}
});

test('an offline review competing with a synced undo is kept until a shared choice',async()=>{
 const a=repo(),b=repo();let now=Date.now();
 const transfer=(from,to)=>{
  const known=new Set(collectSyncIds(to,true));
  return applySyncOps(to,collectSyncOps(from,collectSyncIds(from,true).filter(id=>!known.has(id))),{clockToleranceMs:365*86400000});
 };
 const answer=(service,p,rating)=>service.grade({sessionId:p.sessionId,token:p.item.token,revision:p.item.revision,rating});
 try{
  const sa=await StudyService.create(a,()=>now),f=a.create({kind:'folder',title:'牌组'}).node,card=create(a,sa,f.id);
  b.importData([a.getNode(f.id),a.getNode(card.id)],'sync-test');
  const sb=await StudyService.create(b,()=>now);
  const first=sa.start();answer(sa,first,3);assert.equal(transfer(a,b).applied,2);
  now++;sa.undo(first.item.token);
  now=b.query('SELECT due_at FROM review_cards WHERE node_id=?').get(card.id).due_at;
  const later=sb.start();answer(sb,later,3);
  const conflict=transfer(a,b).conflicts[0];
  assert.equal(conflict.incoming.action,'undo');
  assert.equal(conflict.local.action,'snapshot');
  assert.equal(b.query('SELECT undone_at FROM review_log WHERE event_id=?').get(first.item.token).undone_at,null);
  resolveSyncConflict(b,'2026-11-12T00-00-00-000Z_01234567890123456789.json',conflict,'incoming');
  assert.equal(b.query('SELECT stage FROM review_cards WHERE node_id=?').get(card.id).stage,0);
  assert.notEqual(b.query('SELECT undone_at FROM review_log WHERE event_id=?').get(first.item.token).undone_at,null);
  transfer(b,a);
  assert.deepEqual(applySyncDecisions(a,collectSyncDecisions(b)),{applied:1,errors:[]});
  assert.equal(a.query('SELECT stage FROM review_cards WHERE node_id=?').get(card.id).stage,0);
 }finally{a.close();b.close();}
});
test('留存判定和搁置标签随排程同步',async()=>{
 const a=repo(),b=repo();let now=Date.now()+60000;
 try{
  const sa=await StudyService.create(a,()=>now),fa=a.create({kind:'folder',title:'牌组A'}).node,ca=create(a,sa,fa.id);
  b.importData([
   {id:fa.id,parentId:null,sourceId:null,kind:'folder',title:'牌组A',content:'',answer:'',anchor:null,position:0},
   {id:ca.id,parentId:fa.id,sourceId:null,kind:'cloze',title:'题目',content:'问题',answer:'答案',anchor:null,position:1},
  ],'sync-tags');
  const sb=await StudyService.create(b,()=>now);sb.setEnabled(ca.id,true);
  const tolerant={clockToleranceMs:365*86400000};
  const transfer=()=>applySyncOps(b,collectSyncOps(a,collectSyncIds(a,true)),tolerant);
  const tag=(db,name)=>Boolean(db.query('SELECT 1 FROM node_tags WHERE node_id=? AND tag=?').get(ca.id,name));
  // A 加留存判定 → B 也变成 hold，复习/待办一起关掉
  sa.setHold(ca.id,true);transfer();
  assert.equal(tag(b,'hold'),true);
  assert.equal(Number(b.query('SELECT enabled FROM review_cards WHERE node_id=?').get(ca.id).enabled),0);
  assert.equal(Number(b.query('SELECT enabled FROM reading_state WHERE node_id=?').get(ca.id).enabled),0);
  // A 取消留存判断 → B 跟着按原来源恢复复习
  sa.setHold(ca.id,false);transfer();
  assert.equal(tag(b,'hold'),false);
  assert.equal(Number(b.query('SELECT enabled FROM review_cards WHERE node_id=?').get(ca.id).enabled),1);
  assert.equal(Number(b.query('SELECT enabled FROM reading_state WHERE node_id=?').get(ca.id).enabled),0);
  // A 搁置到次日 → B 的 buried 标签与到期时间一致
  sa.bury(ca.id);transfer();
  assert.equal(tag(b,'buried'),true);
  assert.equal(Number(b.query('SELECT due_at FROM review_cards WHERE node_id=?').get(ca.id).due_at),
    Number(a.query('SELECT due_at FROM review_cards WHERE node_id=?').get(ca.id).due_at));
  // 复习一次会清掉 buried，这个状态也要同步过去
  a.query('UPDATE review_cards SET buried_until=0 WHERE node_id=?').run(ca.id);
  b.query('UPDATE review_cards SET buried_until=0 WHERE node_id=?').run(ca.id);
  now=Number(a.query('SELECT due_at FROM review_cards WHERE node_id=?').get(ca.id).due_at)+1000;
  const graded=sa.start(fa.id,'cards');
  assert.equal(graded.item?.id,ca.id);
  if(graded.item)sa.grade({sessionId:graded.sessionId,token:graded.item.token,revision:graded.item.revision,rating:3});
  transfer();
  assert.equal(tag(b,'buried'),false);
 }finally{a.close();b.close();}
});

test('离线评分带学习步抖动和跨日学习时，两端 due_at / stage / learning_step / day_learning 完整收敛',async()=>{
 const a=repo(),b=repo();let now=Date.UTC(2026,10,20,2,0,0);
 try{
  const sa=await StudyService.create(a,()=>now);
  const f=a.create({kind:'folder',title:'离线收敛'}).node;
  await sa.hierarchyChanged();
  const cardA=create(a,sa,f.id),cardB=create(a,sa,f.id),cardDay=create(a,sa,f.id);
  b.importData([a.getNode(f.id),a.getNode(cardA.id),a.getNode(cardB.id),a.getNode(cardDay.id)],'sync-fuzz');
  const sb=await StudyService.create(b,()=>now);
  for(const id of [cardA.id,cardB.id,cardDay.id])sb.setEnabled(id,true);
  // 开启默认学习步抖动（与真机一致）
  const tolerant={clockToleranceMs:365*86400000};
  const syncPair=()=>{
   const aIds=new Set(collectSyncIds(a,true)),bIds=new Set(collectSyncIds(b,true));
   applySyncOps(b,collectSyncOps(a,[...aIds].filter(id=>!bIds.has(id))),tolerant);
   applySyncOps(a,collectSyncOps(b,[...bIds].filter(id=>!aIds.has(id))),tolerant);
  };
  // 离线：A 评 cardA，B 评 cardB（均走 10m 学习步 + learningStepFuzz）
  const saSnap=sa.start(f.id,'cards');
  const focusedA=saSnap.item.id===cardA.id?saSnap:sa.focus(cardA.id);
  sa.grade({sessionId:focusedA.sessionId,token:focusedA.item.token,revision:focusedA.item.revision,rating:3});
  const sbSnap=sb.start(f.id,'cards');
  const focusedB=sbSnap.item.id===cardB.id?sbSnap:sb.focus(cardB.id);
  sb.grade({sessionId:focusedB.sessionId,token:focusedB.item.token,revision:focusedB.item.revision,rating:3});
  // 再测跨日学习步（20h：10:00 -> 次日 06:00，属于 stage=1 且 day_learning=1）
  await sa.saveDeckConfig({folderId:'review-deck:default',overrides:{learningSteps:['1m','20h']}});
  const focusedDay=sa.focus(cardDay.id);
  sa.grade({sessionId:focusedDay.sessionId,token:focusedDay.item.token,revision:focusedDay.item.revision,rating:3});
  syncPair();
  const pick=(db,id)=>db.query('SELECT stage,due_at,day_learning,learning_step,state FROM review_cards WHERE node_id=?').get(id);
  for(const id of [cardA.id,cardB.id,cardDay.id]){
   const ra=pick(a,id),rb=pick(b,id);
   assert.equal(ra.due_at,rb.due_at,`due_at should match for ${id}`);
   assert.equal(ra.stage,rb.stage,`stage should match for ${id}`);
   assert.equal(ra.learning_step,rb.learning_step,`learning_step should match for ${id}`);
   assert.equal(ra.day_learning,rb.day_learning,`day_learning should match for ${id}`);
   assert.equal(ra.state,rb.state,`state JSON should match for ${id}`);
   assert.equal(Date.parse(JSON.parse(ra.state).dueAt),ra.due_at,`state.dueAt should equal due_at for ${id}`);
  }
  assert.equal(pick(b,cardA.id).learning_step,1);
  assert.equal(pick(a,cardB.id).learning_step,1);
  assert.equal(pick(b,cardDay.id).day_learning,1);
 }finally{a.close();b.close();}
});
test('陈旧排程冲突：卡片在那之后又变过就不再可应用，仍停在某一侧时保留给用户选',async()=>{
 const db=repo();
 try{
  const service=await StudyService.create(db,()=>1_000),folder=db.create({kind:'folder',title:'牌组'}).node;
  const card=create(db,service,folder.id);
  const schedule=(due,stage,lastReviewAt)=>JSON.stringify({
   reading:{enabled:0,due_at:1000,interval_ms:0,reps:0,last_read_at:null},
   review:{enabled:1,due_at:due,stage,algorithm_version:'ts-fsrs/6.0.0:FSRS-6',
     state:JSON.stringify({stability:1,difficulty:5,state:stage===2?2:1,dueAt:new Date(due).toISOString(),
       lastReviewAt:lastReviewAt?new Date(lastReviewAt).toISOString():null,cardId:card.id,reps:1,lapses:0,scheduledDays:0,learningStep:0})},
   leech:false,hold:false,buried:false,
  });
  const conflict=(localDue,incomingDue,at)=>({
   nodeId:card.id,opId:'schedule:incoming',opAt:at,localAt:at,
   local:{id:'schedule:local',kind:'schedule',nodeId:card.id,reviewedAt:at,afterState:schedule(localDue,2,at-1000)},
   incoming:{id:'schedule:incoming',kind:'schedule',nodeId:card.id,reviewedAt:at,afterState:schedule(incomingDue,2,at-1000)},
  });
  const setCard=(due,stage,lastReviewAt)=>{
   db.query('UPDATE review_cards SET due_at=?,stage=?,state=? WHERE node_id=?')
    .run(due,stage,JSON.stringify({stability:1,difficulty:5,state:stage,dueAt:new Date(due).toISOString(),
      lastReviewAt:lastReviewAt?new Date(lastReviewAt).toISOString():null,cardId:card.id,reps:2,lapses:0,scheduledDays:0,learningStep:0}),card.id);
  };
  // 本机正好停在「对端那一侧」：仍然可用，交给用户选
  setCard(2000,2,1000);
  assert.equal(isObsoleteConflict(db,conflict(1000,2000,2000)),false);
  // 本机两边都不是，但卡片没有新的活动（时间早于冲突）：保留
  setCard(3000,2,1000);
  assert.equal(isObsoleteConflict(db,conflict(1000,2000,2000)),false);
  // 本机两边都不是，且卡片在冲突之后又复习过：陈旧，不能应用
  setCard(4000,2,9000);
  assert.equal(isObsoleteConflict(db,conflict(1000,2000,2000)),true);
 }finally{db.close();}
});

test('陈旧评分冲突：本机状态两边都不是、且之后又复习过 → 归档而不是留在列表里点不动',async()=>{
 const db=repo();
 try{
  const service=await StudyService.create(db,()=>1_000),folder=db.create({kind:'folder',title:'牌组'}).node;
  const card=create(db,service,folder.id);
  const stateJson=(due,rating,reps)=>JSON.stringify({stability:1,difficulty:5,state:2,scheduleStatus:'review',
    dueAt:new Date(due).toISOString(),lastReviewAt:new Date(due-1000).toISOString(),
    cardId:card.id,reps,lapses:0,scheduledDays:1,learningStep:0});
  const conflict=(localDue,incomingDue,at)=>({
   nodeId:card.id,opId:'op-incoming',opAt:at,localAt:at,
   local:{id:'op-local',kind:'fsrs',nodeId:card.id,reviewedAt:at,afterState:stateJson(localDue,3,2)},
   incoming:{id:'op-incoming',kind:'fsrs',nodeId:card.id,reviewedAt:at,afterState:stateJson(incomingDue,4,2)},
  });
  const setCard=(due,reps)=>{
   db.query('UPDATE review_cards SET due_at=?,stage=2,state=? WHERE node_id=?')
    .run(due,stateJson(due,3,reps),card.id);
  };

  // 本机正好是对端那一版：仍可用
  setCard(2000,2);
  assert.equal(isObsoleteConflict(db,conflict(1000,2000,2000)),false);
  // 两边都不是，卡片也没有更新的活动：保留
  setCard(3000,2);
  assert.equal(isObsoleteConflict(db,conflict(1000,2000,9000)),false);
  // 两边都不是，且卡片在冲突之后又复习过：陈旧
  setCard(4000,5);
  assert.equal(isObsoleteConflict(db,conflict(1000,2000,2000)),true);
 }finally{db.close();}
});

test('sender interday learning survives different peer cutoffs, pause and undo',async()=>{
 const a=repo(),b=repo();let now=new Date(2026,11,1,10).getTime();
 const transfer=()=>{
  const known=new Set(collectSyncIds(b,true));
  return applySyncOps(b,collectSyncOps(a,collectSyncIds(a,true).filter(id=>!known.has(id))),{clockToleranceMs:365*86400000});
 };
 try{
  const sa=await StudyService.create(a,()=>now),cfgA=sa.config();
  await sa.saveConfig({settings:{...cfgA.settings,dayStartHour:4,enableShortTerm:true,
   learningSteps:['1m','20h'],learningStepFuzz:false},shortcuts:cfgA.shortcuts});
  const f=a.create({kind:'folder',title:'日切同步'}).node,card=create(a,sa,f.id);
  await sa.hierarchyChanged();
  b.importData([a.getNode(f.id),a.getNode(card.id)],'study-day-test');
  const sb=await StudyService.create(b,()=>now),cfgB=sb.config();
  await sb.saveConfig({settings:{...cfgB.settings,dayStartHour:8},shortcuts:cfgB.shortcuts});
  const p=sa.startDeck(f.id,'cards');
  sa.grade({sessionId:p.sessionId,token:p.item.token,revision:p.item.revision,rating:3});
  const state=db=>db.query('SELECT day_learning,learning_step,stage,state,due_at,enabled FROM review_cards WHERE node_id=?').get(card.id);
  assert.equal(state(a).day_learning,1);
  transfer();
  assert.deepEqual(state(b),state(a),'incoming grade must retain sender interday classification');
  now++;
  const paused=sa.setEnabled(card.id,false);
  transfer();
  assert.deepEqual(state(b),state(a),'schedule snapshots must retain the classification');
  now++;
  sa.restoreEnabledBatch([paused],true);
  transfer();
  assert.deepEqual(state(b),state(a),'undo must retain the classification');
  assert.equal(state(b).day_learning,1);
  assert.equal(transfer().applied,0);
 }finally{a.close();b.close();}
});

test('prerequisite settings and final schedules converge in either arrival order and relock an active queue',async()=>{
 for(const settingsFirst of [false,true]){
  const a=repo(),b=repo();let now=Date.now()+1000;
  try{
   const sa=await StudyService.create(a,()=>now),cfg=sa.config();
   await sa.saveConfig({settings:{...cfg.settings,rescheduleOnChange:true,enableShortTerm:false,reviewFuzz:false,loadBalance:false,buryNew:false,buryReview:false,buryLearning:false},shortcuts:cfg.shortcuts});
   const f=a.create({kind:'folder',title:'Source'}).node;
   const target=a.create({kind:'folder',title:'Dependent'}).node;
   await sa.hierarchyChanged();
   const child=create(a,sa,f.id),parent=create(a,sa,target.id,'cloze','Parent','Content');
   sa.setPrerequisite({id:parent.id,prerequisiteId:child.id,mode:'require'});
   b.importData([f,target,child,parent].map(n=>a.getNode(n.id)),'prerequisite-sync');
   const sb=await StudyService.create(b,()=>now);
   const transfer=()=>{const result=applySyncOps(b,collectSyncOps(a,collectSyncIds(a,true)),{clockToleranceMs:365*86400000});sb.invalidate();return result;};
   const p=sa.startDeck(f.id,'cards');
   sa.grade({sessionId:p.sessionId,token:p.item.token,revision:p.item.revision,rating:4});
   const state=db=>JSON.parse(db.query('SELECT state FROM review_cards WHERE node_id=?').get(child.id).state);
   const days=state(a).finalIntervalDays;
   const graded=state(a);
   assert.equal(graded.algorithmIntervalDays,graded.scheduledDays);
   assert.equal(graded.algorithmRoundedDays,days);
   assert.equal(graded.algorithmDueAt,graded.dueAt);
   assert.ok(days>=4);
   now++;
   await sa.saveConfig({settings:{...sa.config().settings,prerequisiteReviewDays:days+1},shortcuts:cfg.shortcuts});
   const settings=()=>{b.receiveSyncedSettings(a.exportSyncedSettings('sender'),'sender','receiver');return sb.reloadSettings(false);};
   if(settingsFirst)await settings();
   transfer();
   assert.equal(state(b).finalIntervalDays,days);
   if(!settingsFirst){
    assert.equal(sb.startDeck(target.id,'cards').item.id,parent.id);
    await settings();
   }
   assert.equal(sb.startDeck(target.id,'cards').item,null);
   now++;
   await sa.saveConfig({settings:{...sa.config().settings,prerequisiteReviewDays:days},shortcuts:cfg.shortcuts});
   await settings();
   assert.equal(sb.startDeck(target.id,'cards').item.id,parent.id);
   now++;
   assert.equal(JSON.stringify(state(b)),JSON.stringify(graded),'receiver reload must preserve serialized memory');
   const paused=sa.setEnabled(child.id,false);
   assert.equal(transfer().conflicts.length,0);
   assert.equal(sb.refresh().item,null,'pause relocks an already displayed review parent');
   now++;
   sa.restoreEnabledBatch([paused],true);transfer();
   assert.equal(sb.startDeck(target.id,'cards').item.id,parent.id);
   assert.equal(transfer().applied,0);
   assert.deepEqual(state(b),state(a));
  }finally{a.close();b.close();}
 }
});

test('choosing a remote review conflict restores final intervals and prerequisite eligibility on both peers',async()=>{
 for(const remoteRating of [1,4]){
  const a=repo(),b=repo();let now=Date.now()+1000;
  const transfer=(from,to)=>{const known=new Set(collectSyncIds(to,true));return applySyncOps(to,collectSyncOps(from,collectSyncIds(from,true).filter(id=>!known.has(id))),{clockToleranceMs:365*86400000});};
  try{
   const sa=await StudyService.create(a,()=>now),cfg=sa.config();
   await sa.saveConfig({settings:{...cfg.settings,enableShortTerm:false,reviewFuzz:false,loadBalance:false,buryNew:false,buryReview:false,buryLearning:false},shortcuts:cfg.shortcuts});
   const f=a.create({kind:'folder',title:'Child deck'}).node,target=a.create({kind:'folder',title:'Parents'}).node;
   await sa.hierarchyChanged();
   const child=create(a,sa,f.id),parent=create(a,sa,target.id,'cloze','Review parent'),todo=create(a,sa,target.id,'topic','Todo parent','Content');
   sa.setPrerequisite({id:parent.id,prerequisiteId:child.id,mode:'require'});
   b.importData([f,target,child,parent,todo].map(n=>a.getNode(n.id)),'conflict-prerequisite');
   const sb=await StudyService.create(b,()=>now);
   await sb.saveConfig({settings:{...sa.config().settings},shortcuts:cfg.shortcuts});
   transfer(a,b);sb.invalidate();
   const answer=(s,rating)=>{const p=s.startDeck(f.id,'cards');s.grade({sessionId:p.sessionId,token:p.item.token,revision:p.item.revision,rating});};
   now++;answer(sb,remoteRating===4?1:4);
   const check=(s,pass)=>{
    s.invalidate();
    assert.equal(s.cardInfo({id:parent.id}).prerequisites.blocked,!pass);
    assert.equal(s.startDeck(target.id,'reading').item?.id??null,todo.id);
    assert.equal(s.startDeck(target.id,'cards').item?.id??null,pass?parent.id:null);
   };
   check(sb,remoteRating!==4);
   now++;answer(sa,remoteRating);
   const result=transfer(a,b);assert.equal(result.conflicts.length,1);
   const conflict=result.conflicts[0];
   resolveSyncConflict(b,'2026-12-01T00-00-00-000Z_01234567890123456789.json',conflict,'incoming');
   check(sb,remoteRating===4);
   transfer(b,a);
   assert.deepEqual(applySyncDecisions(a,collectSyncDecisions(b)),{applied:1,errors:[]});
   check(sa,remoteRating===4);
   const row=db=>db.query('SELECT state,due_at,stage,day_learning FROM review_cards WHERE node_id=?').get(child.id);
   assert.deepEqual(row(a),row(b));
   assert.equal(JSON.parse(row(b).state).finalIntervalDays,JSON.parse(conflict.incoming.afterState).finalIntervalDays);
   assert.deepEqual(applySyncDecisions(a,collectSyncDecisions(b)),{applied:0,errors:[]});
   check(sa,remoteRating===4);
  }finally{a.close();b.close();}
 }
});

test('a queue snapshot preserves a known interday classification on a legacy review state',async()=>{
 const a=repo(),b=repo();
 const early=new Date();early.setUTCDate(early.getUTCDate()-10);early.setUTCHours(3,55,0,0);
 let now=early.getTime();
 try{
  const source=a.create({kind:'folder',title:'Legacy learning'}).node;
  const sa=await StudyService.create(a,()=>now);
  const configure=async(service,dayStartHour)=>{
   const config=service.config();
   await service.saveConfig({settings:{...config.settings,dayStartHour,enableShortTerm:true,
    learningSteps:['1m','10m'],learningStepFuzz:false},shortcuts:config.shortcuts});
  };
  await configure(sa,4);
  const child=create(a,sa,source.id);
  b.importData([source,child].map(node=>a.getNode(node.id)),'legacy-study-day');
  const sb=await StudyService.create(b,()=>now);await configure(sb,8);
  const transfer=(transform=op=>op)=>{
   const received=new Set(collectSyncIds(b,true));
   const events=collectSyncOps(a,collectSyncIds(a,true).filter(id=>!received.has(id))).map(transform);
   const result=applySyncOps(b,events);
   assert.deepEqual(result.conflicts,[]);
   sb.invalidate();
   return events;
  };
  transfer();
  now++;
  const current=sa.startDeck(source.id,'cards');
  sa.grade({sessionId:current.sessionId,token:current.item.token,revision:current.item.revision,rating:3});
  const row=db=>db.query('SELECT enabled,stage,state,day_learning,due_at,learning_step FROM review_cards WHERE node_id=?').get(child.id);
  const gradeState=JSON.parse(row(a).state);
  assert.equal(gradeState.dayLearning,1);
  delete gradeState.dayLearning;delete gradeState.finalIntervalDays;
  const legacy=JSON.stringify(gradeState);
  a.query('UPDATE review_cards SET state=? WHERE node_id=?').run(legacy,child.id);
  a.query('UPDATE review_log SET after_state=? WHERE event_id=?').run(legacy,current.item.token);
  transfer();
  assert.equal(row(b).state,legacy);
  assert.equal(row(b).day_learning,0,'the legacy score alone falls back to the receiver cutoff');
  now++;
  const pause=sa.setEnabled(child.id,false);
  sb.setEnabled(child.id,false);
  assert.equal(row(b).day_learning,0);
  const paused=transfer();
  assert.deepEqual(row(b),row(a),'the queue snapshot must carry the already known sender classification');
  assert.equal(row(b).day_learning,1);
  assert.equal(applySyncOps(b,paused).applied,0);

  now++;
  sa.restoreEnabledBatch([pause],true);
  const strip=text=>{
   const snapshot=JSON.parse(text);
   delete snapshot.review.day_learning;
   return JSON.stringify(snapshot);
  };
  const oldSnapshot=transfer(op=>op.kind==='schedule'?{...op,beforeState:strip(op.beforeState),afterState:strip(op.afterState)}:op);
  assert.deepEqual(row(b),row(a),'an older queue snapshot must preserve the known local classification for unchanged memory');
  assert.equal(row(b).state,legacy);
  assert.equal(applySyncOps(b,oldSnapshot).applied,0);
 }finally{a.close();b.close();}
});

test('signed dual-library replay converges on both enrollment choices, their undo, and both parent queues',async()=>{
 const a=repo(),b=repo(),day=86400000,secret='study-enrollment-fixture';
 let now=Date.now()-20*day,server;
 try{
  const sa=await StudyService.create(a,()=>now),config=sa.config();
  const settings={...config.settings,enableShortTerm:false,reviewFuzz:false,loadBalance:false,readingInitialDays:4,dayStartHour:4,buryNew:false,buryReview:false,buryLearning:false};
  await sa.saveConfig({settings,shortcuts:config.shortcuts});
  const deck=a.create({kind:'folder',title:'Child deck'}).node,target=a.create({kind:'folder',title:'Parents'}).node;
  await sa.hierarchyChanged();
  const child=create(a,sa,deck.id),parent=create(a,sa,target.id,'cloze','Review parent'),todo=create(a,sa,target.id,'topic','Todo parent','Content');
  sa.setPrerequisite({id:parent.id,prerequisiteId:child.id,mode:'require'});
  b.importData([deck,target,child,parent,todo].map(node=>a.getNode(node.id)),'signed-enrollment');
  const sb=await StudyService.create(b,()=>now);
  await sb.saveConfig({settings:{...settings,dayStartHour:8},shortcuts:config.shortcuts});
  const errors=[];
  server=createSyncHttpServer({passphrase:()=>secret,verify:createSyncRequestVerifier(':memory:'),waitForDatabase:async()=>{},
   call:async(action,payload)=>{
    assert.equal(action,'syncApplyOps');
    const result=applySyncOps(b,payload.ops);
    sb.invalidate();
    return result;
   },getVersion:()=> 'fixture',deviceId:'peer',async promoteLegacyDecisions(){},async writeConflicts(){},
   onError(error){errors.push(error);}});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const post=syncPeerPost('127.0.0.1:'+server.address().port,secret);
  const transfer=async()=>{
   const known=new Set(collectSyncIds(b,true));
   const ops=collectSyncOps(a,collectSyncIds(a,true).filter(id=>!known.has(id)));
   assert.ok(ops.length>0);
   const result=await post('/sync/push',{ops});
   assert.deepEqual(result.conflicts,[]);
   assert.equal(result.applied,ops.length);
   const duplicate=await post('/sync/push',{ops});
   assert.equal(duplicate.applied,0);
   assert.equal(duplicate.skipped,ops.length);
  };
  const state=db=>({
   review:db.query('SELECT enabled,stage,state,due_at,learning_step,day_learning FROM review_cards WHERE node_id=?').get(child.id),
   reading:db.query('SELECT enabled,due_at,interval_ms,reps,last_read_at FROM reading_state WHERE node_id=?').get(child.id),
   reviews:db.query('SELECT event_id,rating,undone_at FROM review_log WHERE node_id=?').all(child.id),
   readings:db.query('SELECT event_id,action,undone_at FROM reading_log WHERE node_id=?').all(child.id),
  });
  const check=pass=>{
   assert.deepEqual(state(b),state(a));
   for(const service of [sa,sb]){
    assert.equal(service.cardInfo({id:parent.id}).prerequisites.blocked,!pass);
    assert.equal(service.startDeck(target.id,'cards').item?.id??null,pass?parent.id:null);
    assert.equal(service.startDeck(target.id,'reading').item?.id??null,todo.id);
   }
  };
  const submit=(snapshot,answer)=>sa.grade({sessionId:snapshot.sessionId,token:snapshot.item.token,revision:snapshot.item.revision,...answer});
  await transfer();check(false);
  now++;submit(sa.startDeck(deck.id,'cards'),{rating:4});await transfer();check(true);
  assert.ok(JSON.parse(state(a).review.state).finalIntervalDays>=4);
  now++;sa.setEnabled(child.id,false);await transfer();check(false);
  now++;submit(sa.startDeck(deck.id,'reading'),{action:'read'});await transfer();check(false);
  const paused=state(a);
  assert.equal(paused.reading.interval_ms,4*day);
  now=paused.reading.due_at;
  for(const memoryMode of ['preserve','new']){
   const snapshot=sa.startDeck(deck.id,'reading');
   assert.equal(snapshot.item?.id,child.id);
   const {change}=sa.enrollReading({id:child.id,sessionId:snapshot.sessionId,token:snapshot.item.token,revision:snapshot.item.revision,memoryMode});
   await transfer();check(memoryMode==='preserve');
   const enrolled=state(a);
   assert.equal(enrolled.reading.enabled,0);
   assert.equal(enrolled.review.enabled,1);
   assert.deepEqual(enrolled.reviews,paused.reviews);
   assert.deepEqual(enrolled.readings,paused.readings);
   if(memoryMode==='preserve'){
    assert.equal(enrolled.review.state,paused.review.state);
    assert.equal(enrolled.review.due_at,paused.review.due_at);
   }else assert.equal(enrolled.review.stage,0);
   now++;sa.undoReadingEnrollment(change);await transfer();check(false);
   assert.deepEqual(state(a),paused);
   now++;
  }
  assert.notEqual(sa.config().settings.dayStartHour,sb.config().settings.dayStartHour);
  assert.deepEqual(errors,[]);
 }finally{
  if(server?.listening)await new Promise(resolve=>server.close(resolve));
  a.close();b.close();
 }
});


test('已彻底清除卡片的 syncPendingOp 在重放和新到达时自动清理，不阻塞同步状态',async()=>{
  const a=repo(),b=repo();let now=Date.now()+60000;
  try{
    const sa=await StudyService.create(a,()=>now),fa=a.create({kind:'folder',title:'牌组'}).node,ca=create(a,sa,fa.id);
    const p=sa.start();
    sa.grade({sessionId:p.sessionId,token:p.item.token,revision:p.item.revision,rating:4});
    const ops=collectSyncOps(a,collectSyncIds(a));
    assert.equal(ops.length,1);

    const {createEventIndexReader,eventIndexDifference,eventIdsDigest}=require('../dist/storage-test.cjs');
    const reader=createEventIndexReader(b);
    const before=reader.digest(true,true,true);
    const available=ops.map(op=>op.id);
    const missing=()=>eventIndexDifference(reader.listing(true,true).ids,'',{ids:available},
      reader.listing(true,true).retiredIds,true).toFetch;

    // 场景 1：先暂存再在本地彻底清除卡片 -> replayPendingSyncOps 清理陈旧暂存
    const deferred=applySyncOps(b,ops,{clockToleranceMs:365*86400000});
    assert.equal(deferred.deferred,1);
    assert.equal(b.query("SELECT count(*) n FROM settings WHERE key GLOB 'syncPendingOp:*'").get().n,1);
    b.importData([
      {id:fa.id,parentId:null,sourceId:null,kind:'folder',title:'牌组',content:'',answer:'',anchor:null,position:0},
      {id:ca.id,parentId:fa.id,sourceId:null,kind:'cloze',title:'题目',content:'问题',answer:'答案',anchor:null,position:1},
    ],'sync-purged-op');
    b.remove(ca.id,'branch');
    b.trashPurge(ca.id);
    const replayed=replayPendingSyncOps(b,{clockToleranceMs:365*86400000});
    assert.equal(replayed.applied,0);
    assert.equal(b.query("SELECT count(*) n FROM settings WHERE key GLOB 'syncPendingOp:*'").get().n,0);

    assert.equal(reader.digest(true,true,true),eventIdsDigest(available));
    assert.deepEqual(missing(),[]);
    assert.deepEqual(reader.listing(true).retiredIds,[],'旧协议仍只交换记忆事件回执');
    const receiptReply=reader.listing(true,true);
    assert.deepEqual(eventIndexDifference(available,'',receiptReply,[],true),{toFetch:[],toSend:[]});
    assert.throws(()=>eventIndexDifference(available,'',receiptReply),/Invalid event index/);

    // 场景 2：卡片已彻底清除后首次收到另一个 op，直接写回执。
    const next={...ops[0],id:ops[0].id+':next'};
    const incoming=applySyncOps(b,[next],{clockToleranceMs:365*86400000});
    assert.equal(incoming.skipped,1);
    assert.equal(incoming.deferred,0);
    assert.equal(b.query("SELECT count(*) n FROM settings WHERE key GLOB 'syncPendingOp:*'").get().n,0);
    assert.deepEqual(new Set(reader.listing(true,true).retiredIds),new Set([ops[0].id,next.id]));
    b.writeSyncedNode({id:ca.id,parentId:fa.id,folderId:fa.id,sourceId:null,kind:'cloze',
      title:'题目',content:'问题',answer:'答案',anchor:null,position:1},null);
    await StudyService.create(b,()=>now);
    assert.deepEqual(reader.listing(true,true).retiredIds,[]);
    assert.equal(reader.digest(true,true,true),before);
    assert.deepEqual(missing(),[ops[0].id]);
    assert.equal(applySyncOps(b,ops,{clockToleranceMs:365*86400000}).applied,1);
  }finally{a.close();b.close();}
});

test('回收站里的卡片直接落地对端复习操作，不滞留 syncPendingOp 且恢复后状态一致',async()=>{
  const a=repo(),b=repo();let now=Date.now()+60000;
  try{
    const sa=await StudyService.create(a,()=>now),fa=a.create({kind:'folder',title:'牌组'}).node,ca=create(a,sa,fa.id);
    b.importData([
      {id:fa.id,parentId:null,sourceId:null,kind:'folder',title:'牌组',content:'',answer:'',anchor:null,position:0},
      {id:ca.id,parentId:fa.id,sourceId:null,kind:'cloze',title:'题目',content:'问题',answer:'答案',anchor:null,position:1},
    ],'sync-trashed-op');
    const sb=await StudyService.create(b,()=>now);
    sb.register(ca.id);
    b.remove(ca.id,'branch');

    const p=sa.start();
    sa.grade({sessionId:p.sessionId,token:p.item.token,revision:p.item.revision,rating:4});
    const ops=collectSyncOps(a,collectSyncIds(a));
    const applied=applySyncOps(b,ops,{clockToleranceMs:365*86400000});
    assert.equal(applied.applied,1,'回收站卡片应直接落地复习操作');
    assert.equal(applied.deferred,0,'不应滞留为暂存操作');
    assert.equal(b.query("SELECT count(*) n FROM settings WHERE key GLOB 'syncPendingOp:*'").get().n,0);
    assert.equal(b.query('SELECT count(*) n FROM review_log WHERE node_id=?').get(ca.id).n,1);
    assert.equal(b.query('SELECT eligible FROM review_cards WHERE node_id=?').get(ca.id).eligible,0,'仍在回收站时不可出卡');

    b.trashRestore(ca.id);
    assert.equal(b.query('SELECT eligible FROM review_cards WHERE node_id=?').get(ca.id).eligible,1,'恢复后可正常出卡');
    assert.equal(
      b.query('SELECT state FROM review_cards WHERE node_id=?').get(ca.id).state,
      a.query('SELECT state FROM review_cards WHERE node_id=?').get(ca.id).state,
      '恢复后两端记忆状态完全一致',
    );
  }finally{a.close();b.close();}
});

test('安卓留存后态只多同值 stage 时不重复写排程，错误阶段仍冲突',async()=>{
 const db=repo();let now=Date.now()-10000;
 try {
  const service=await StudyService.create(db,()=>now),folder=db.create({kind:'folder',title:'组'}).node;
  const card=create(db,service,folder.id),p=service.start();
  service.grade({sessionId:p.sessionId,token:p.item.token,revision:p.item.revision,rating:4});
  now+=1000;service.setHold(card.id,true);
  const op=collectSyncOps(db,collectSyncIds(db,true)).find(x=>x.kind==='schedule'&&JSON.parse(x.afterState).hold);
  const read=()=>db.query('SELECT * FROM review_cards WHERE node_id=?').get(card.id);
  const original=read();assert.ok(original.stage>0);
  function replay(stage){
   const after=JSON.parse(op.afterState);
   after.review.state=JSON.stringify({...JSON.parse(after.review.state),stage});
   return applySyncOps(db,[{...op,id:'schedule:'+require('node:crypto').randomUUID(),afterState:JSON.stringify(after),reviewedAt:++now}]);
  }
  const ack=replay(original.stage);assert.equal(ack.conflicts.length,0);assert.equal(ack.applied,1);
  assert.deepEqual(read(),original);assert.equal(replay(original.stage+1).conflicts.length,1);
 }finally{db.close();}
});
