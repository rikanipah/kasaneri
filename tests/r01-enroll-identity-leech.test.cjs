const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,rmSync}=require('node:fs');
const os=require('node:os');
const {join,resolve}=require('node:path');
const {Worker}=require('node:worker_threads');
const {Repository,StudyService,DEFAULT_SETTINGS,DatabaseClient}=require('../dist/storage-test.cjs');

DEFAULT_SETTINGS.learnAheadMinutes=0;DEFAULT_SETTINGS.directoryDispersion=false;DEFAULT_SETTINGS.learningStepFuzz=false;DEFAULT_SETTINGS.reviewFuzz=false;DEFAULT_SETTINGS.loadBalance=false;

const roots=[];
test.after(()=>{for(const dir of roots)try{rmSync(dir,{recursive:true,force:true});}catch{}});
function repo(){const dir=mkdtempSync(join(os.tmpdir(),'kasaneri-r01-'));roots.push(dir);return new Repository(dir);}
const base=new Date(2026,11,15,12,0,0).getTime();
function dayStart(ms,hour=4){const d=new Date(ms);if(d.getHours()<hour)d.setDate(d.getDate()-1);d.setHours(hour,0,0,0);return d.getTime();}
function studyDay(ms,hour,days){const d=new Date(dayStart(ms,hour));d.setDate(d.getDate()+days);d.setHours(hour,0,0,0);return d.getTime();}
async function serviceOf(db,now,settings={}){
 const service=await StudyService.create(db,()=>now());
 const config=service.config();
 await service.saveConfig({
  settings:{...config.settings,enableShortTerm:false,loadBalance:false,reviewFuzz:false,learningStepFuzz:false,directoryDispersion:false,learnAheadMinutes:0,...settings},
  shortcuts:config.shortcuts,
 });
 return service;
}
function cloze(db,service,parentId,title,content='问题',answer='答案'){
 const node=db.create({parentId,kind:'cloze',title}).node;
 db.save({id:node.id,revision:0,content,answer});
 service.register(node.id);
 service.invalidate();
 return db.getNode(node.id);
}
function snap(db,id){
 return {
  review:db.query('SELECT enabled,due_at,stage,state,algorithm_version,review_deck_id,revision FROM review_cards WHERE node_id=?').get(id),
  reading:db.query('SELECT enabled,due_at,interval_ms,reps,last_read_at,revision FROM reading_state WHERE node_id=?').get(id),
  priority:db.query('SELECT priority FROM nodes WHERE id=?').get(id).priority,
 };
}
function minimal(db,id){
 const row=snap(db,id);
 return {
  review:{enabled:row.review.enabled,due_at:row.review.due_at,stage:row.review.stage,state:row.review.state,review_deck_id:row.review.review_deck_id},
  reading:{enabled:row.reading.enabled,due_at:row.reading.due_at,interval_ms:row.reading.interval_ms,reps:row.reading.reps,last_read_at:row.reading.last_read_at},
  priority:row.priority,
 };
}
function grade(service,snapshot,rating){
 return service.grade({sessionId:snapshot.sessionId,token:snapshot.item.token,revision:snapshot.item.revision,rating});
}
async function learnedCard(db,service,now,title,{folderId,deckId,priority=5,rating=4}={}){
 const card=cloze(db,service,folderId,title);
 if(priority!==5)service.setPriority(card.id,priority);
 if(deckId)db.zones.moveCards('review',[card.id],deckId);
 service.setEnabled(card.id,true);
 const open=service.start();
 assert.equal(open.item?.id,card.id);
 grade(service,open,rating);
 return card;
}
function assertPausedAtWait(db,id,due,{priority,review,deck}){
 const row=snap(db,id);
 assert.equal(Number(row.review.enabled),0);
 assert.equal(Number(row.reading.enabled),1);
 assert.equal(Number(row.reading.due_at),due);
 assert.equal(Number(row.reading.interval_ms),0);
 assert.equal(Number(row.reading.reps),0);
 assert.equal(row.reading.last_read_at,null);
 if(priority!==undefined)assert.equal(row.priority,priority);
 if(review)assert.equal(row.review.state,review.state);
 if(deck)assert.equal(row.review.review_deck_id,deck);
}

test('R01-1 新检测卡默认登记默认牌组，加入复习直接进入 FSRS 且无需询问',async()=>{
 const db=repo();let now=base;
 try{
  const service=await serviceOf(db,()=>now),folder=db.create({kind:'folder',title:'待办'}).node;
  const card=cloze(db,service,folder.id,'新检测卡');
  assert.equal(db.query('SELECT review_deck_id FROM review_cards WHERE node_id=?').get(card.id).review_deck_id,'review-deck:default');
  const preview=service.previewEnrollment([card.id]);
  assert.deepEqual(preview,{total:1,direct:1,needChoice:0,choiceIds:[]});
  const change=service.setEnabled(card.id,true);
  assert.ok(change);
  const row=snap(db,card.id);
  assert.equal(Number(row.review.enabled),1);
  assert.equal(Number(row.reading.enabled),0);
  assert.equal(row.review.review_deck_id,'review-deck:default');
  assert.equal(JSON.parse(row.review.state).lastReviewAt,null);
  assert.equal(Number(row.review.due_at),now);
  assert.equal(service.previewEnrollment([card.id]).needChoice,0,'已在复习中无需再问');
 }finally{db.close();}
});

test('R01-2 保留原有记忆：原到期不变、牌组与优先度不动、历史连续、可撤销；重置保留历史并重新初始化',async()=>{
 const db=repo();let now=base;
 try{
  const service=await serviceOf(db,()=>now,{newCardWaitDays:0}),folder=db.create({kind:'folder',title:'待办'}).node;
  const custom=db.zones.createContainer('review','自定义牌组');
  await service.hierarchyChanged();
  const card=await learnedCard(db,service,()=>now,'有记忆检测卡',{folderId:folder.id,deckId:custom,priority:8});
  const learned=minimal(db,card.id);
  const history=()=>db.query('SELECT event_id,rating,undone_at FROM review_log WHERE node_id=? ORDER BY event_id').all(card.id);
  const rememberedHistory=history();
  now+=60000;
  service.setEnabled(card.id,false);
  const pausedAt=dayStart(now,4);
  assertPausedAtWait(db,card.id,pausedAt,{priority:8,review:{state:learned.review.state},deck:custom});
  const preview=service.previewEnrollment([card.id]);
  assert.equal(preview.total,1);assert.equal(preview.direct,0);assert.equal(preview.needChoice,1);assert.deepEqual(preview.choiceIds,[card.id]);

  const preserved=service.setEnabled(card.id,true,'preserve');
  const kept=minimal(db,card.id);
  assert.equal(Number(kept.review.enabled),1);
  assert.equal(Number(kept.reading.enabled),0);
  assert.equal(kept.review.state,learned.review.state);
  assert.equal(Number(kept.review.due_at),Number(learned.review.due_at));
  assert.notEqual(Number(kept.review.due_at),now,'保留分支不得把原到期改为今天');
  assert.equal(kept.review.stage,learned.review.stage);
  assert.equal(kept.review.review_deck_id,custom);
  assert.equal(kept.priority,8);
  assert.deepEqual(history(),rememberedHistory);
  service.restoreEnabledBatch([preserved],true);
  assert.deepEqual(minimal(db,card.id),{review:{...learned.review,enabled:0},reading:{enabled:1,due_at:pausedAt,interval_ms:0,reps:0,last_read_at:null},priority:8});

  // 重置：重新初始化 FSRS，保留历史复习记录，退出待办启用复习，牌组不动
  const beforeReset=minimal(db,card.id);
  const reset=service.setEnabled(card.id,true,'new');
  const fresh=minimal(db,card.id);
  const freshState=JSON.parse(fresh.review.state);
  assert.equal(freshState.lastReviewAt,null);
  assert.equal(Number(freshState.reps),0);
  assert.equal(Number(freshState.stability||0),0);
  assert.equal(Number(fresh.review.stage),0);
  assert.equal(Number(fresh.review.enabled),1);
  assert.equal(Number(fresh.reading.enabled),0);
  assert.equal(Number(fresh.review.due_at),now);
  assert.equal(fresh.review.review_deck_id,custom);
  assert.equal(fresh.priority,8);
  assert.deepEqual(history(),rememberedHistory,'重置保留历史复习记录');
  const events=service.cardInfo({id:card.id}).history.filter(row=>row.kind==='event').map(row=>row.label);
  assert.ok(events.includes('重置卡片复习数据'),events.join('/'));
  assert.ok(events.includes('加入复习'),events.join('/'));
  const ops=db.query("SELECT json_extract(after_state,'$.details') AS details FROM study_operations WHERE node_id=? AND kind='schedule' AND session_id='sync-schedule-v1' ORDER BY rowid").all(card.id).map(row=>JSON.parse(row.details));
  const resetOps=ops.filter(row=>row.operation==='reset-review-data'&&row.category==='operation');
  const enrollOps=ops.filter(row=>row.operation==='enroll-review'&&row.category==='review'&&row.reset===true);
  assert.equal(resetOps.length,1);assert.equal(enrollOps.length,1);
  assert.equal(resetOps[0].groupId,enrollOps[0].groupId,'两条记录关联同一次操作');
  service.restoreEnabledBatch([reset],true);
  assert.deepEqual(minimal(db,card.id),beforeReset);
 }finally{db.close();}
});

test('R01-3 100/30/10 批量：只分类一次、弹窗数量准确、取消零写入、确认保留后整批撤销还原',{timeout:30000},async()=>{
 const db=repo();let now=base;
 try{
  const service=await serviceOf(db,()=>now,{newCardWaitDays:0}),folder=db.create({kind:'folder',title:'批量待办'}).node;
  const custom=db.zones.createContainer('review','批量自定义牌组');
  await service.hierarchyChanged();
  const ids=[],freshIds=[],memoryIds=[],resetIds=[];
  for(let i=0;i<100;i++){
   const card=cloze(db,service,folder.id,`批量卡${i}`);
   ids.push(card.id);
   if(i<60){
    freshIds.push(card.id);
   }else if(i<90){
    memoryIds.push(card.id);
    now+=1000;
    service.setPriority(card.id,i%3===0?8:5);
    if(i%2===0)db.zones.moveCards('review',[card.id],custom);
    service.setEnabled(card.id,true);
    const open=service.start();assert.equal(open.item?.id,card.id);
    grade(service,open,4);
    now+=1000;
    service.setEnabled(card.id,false);
   }else{
    resetIds.push(card.id);
    now+=1000;
    service.setEnabled(card.id,true);
    const open=service.start();assert.equal(open.item?.id,card.id);
    grade(service,open,4);
    now+=1000;
    service.setEnabled(card.id,false);
    service.resetMemory(card.id);
    now+=1000;
    service.setEnabled(card.id,false);
   }
  }
  const before=new Map(ids.map(id=>[id,minimal(db,id)]));
  const preview=service.previewEnrollment(ids);
  assert.equal(preview.total,100);
  assert.equal(preview.needChoice,30);
  assert.equal(preview.direct,70);
  assert.deepEqual([...preview.choiceIds].sort(),[...memoryIds].sort());
  assert.deepEqual(new Set(preview.choiceIds),new Set(memoryIds));
  for(const id of ids)assert.deepEqual(minimal(db,id),before.get(id),'分类预览只读');

  // 取消：前端不提交即零写入（以下是取消时不调用后端的等价状态）
  for(const id of ids)assert.deepEqual(minimal(db,id),before.get(id));

  // 写前复核身份：缺少待选决定时整批拒绝且零写入
  assert.throws(()=>service.setEnabledBatch(ids,true,{}),/重新确认|状态已变化/);
  for(const id of ids)assert.deepEqual(minimal(db,id),before.get(id),'拒绝后零写入');

  const decisions={};
  for(const id of memoryIds)decisions[id]='preserve';
  const changes=service.setEnabledBatch(ids,true,decisions);
  assert.equal(changes.length,100);
  for(const id of ids){
   const after=minimal(db,id);
   assert.equal(Number(after.review.enabled),1);
   assert.equal(Number(after.reading.enabled),0);
  }
  for(const id of freshIds.concat(resetIds)){
   const after=minimal(db,id);
   assert.equal(JSON.parse(after.review.state).lastReviewAt,null);
   assert.equal(after.review.review_deck_id,before.get(id).review.review_deck_id);
  }
  for(const id of memoryIds){
   const after=minimal(db,id);
   assert.equal(after.review.state,before.get(id).review.state,'保留原 FSRS 状态');
   assert.equal(Number(after.review.due_at),Number(before.get(id).review.due_at),'保留原到期日');
   assert.equal(after.review.review_deck_id,before.get(id).review.review_deck_id,'牌组位置不动');
   assert.equal(after.priority,before.get(id).priority);
  }
  service.restoreEnabledBatch(changes);
  for(const id of ids)assert.deepEqual(minimal(db,id),before.get(id),'一次撤销恢复整批各自原状');
 }finally{db.close();}
});

test('R01-4 批量确认重置：仅需选择的卡片重置并保留历史，撤销一次全部还原',async()=>{
 const db=repo();let now=base;
 try{
  const service=await serviceOf(db,()=>now,{newCardWaitDays:0}),folder=db.create({kind:'folder',title:'批量重置'}).node;
  const custom=db.zones.createContainer('review','重置自定义牌组');
  await service.hierarchyChanged();
  const fresh=cloze(db,service,folder.id,'新卡');
  const memory=cloze(db,service,folder.id,'有记忆');
  const reset=cloze(db,service,folder.id,'已重置');
  db.zones.moveCards('review',[memory.id],custom);
  service.setEnabled(memory.id,true);grade(service,service.start(),4);now+=1000;service.setEnabled(memory.id,false);
  const log=db.query('SELECT event_id FROM review_log WHERE node_id=?').all(memory.id).map(r=>r.event_id);
  service.setEnabled(reset.id,true);grade(service,service.start(),4);now+=1000;service.setEnabled(reset.id,false);
  service.resetMemory(reset.id);now+=1000;service.setEnabled(reset.id,false);
  const ids=[fresh.id,memory.id,reset.id];
  const before=new Map(ids.map(id=>[id,minimal(db,id)]));
  const preview=service.previewEnrollment(ids);
  assert.equal(preview.total,3);assert.equal(preview.needChoice,1);assert.deepEqual(preview.choiceIds,[memory.id]);
  const changes=service.setEnabledBatch(ids,true,{[memory.id]:'new'});
  assert.equal(changes.length,3);
  const after=minimal(db,memory.id);
  assert.equal(JSON.parse(after.review.state).lastReviewAt,null);
  assert.equal(Number(after.review.stage),0);
  assert.equal(Number(after.review.enabled),1);
  assert.equal(Number(after.reading.enabled),0);
  assert.equal(after.review.review_deck_id,custom);
  assert.equal(Number(after.review.due_at),now);
  assert.deepEqual(db.query('SELECT event_id FROM review_log WHERE node_id=?').all(memory.id).map(r=>r.event_id),log);
  service.restoreEnabledBatch(changes);
  for(const id of ids)assert.deepEqual(minimal(db,id),before.get(id));
 }finally{db.close();}
});

test('R01-5 内容完整性：仅题面、仅答案、空白检测卡均可加入复习并出卡显示答案评分统计',async()=>{
 const db=repo();let now=base;
 try{
  const service=await serviceOf(db,()=>now),folder=db.create({kind:'folder',title:'不完整内容'}).node;
  const cases=[
   ['仅题面',cloze(db,service,folder.id,'仅题面卡','只有问题','')],
   ['仅答案',cloze(db,service,folder.id,'仅答案卡','','只有答案')],
   ['空白',cloze(db,service,folder.id,'空白卡','','')],
  ];
  for(const [label,card] of cases){
   const preview=service.previewEnrollment([card.id]);
   assert.equal(preview.needChoice,0,label+' 应直接加入');
   const change=service.setEnabled(card.id,true);
   assert.ok(change,label+' 可加入复习');
   assert.equal(service.nodeState(card.id).reviewEnabled,true,label+' 已启用复习');
   assert.equal(service.nodeState(card.id).pushEnabled,false,label+' 已退出待办');
  }
  for(let i=0;i<cases.length;i++){
   const [label,card]=cases[i];
   const open=service.start();
   assert.equal(open.item?.id,card.id,label+' 正常出卡');
   assert.equal(open.item?.isTest,true,label+' 显示为检测卡');
   grade(service,open,3);
   assert.equal(db.query('SELECT count(*) n FROM review_log WHERE node_id=?').get(card.id).n,1,label+' 可评分');
  }
  assert.equal(service.start().item,null);
  const summary=service.statistics({}).summary;
  assert.equal(Number(summary.tests),3);
  assert.ok(Number(summary.learned)+Number(summary.newCards)>=3,'加入复习后计入复习统计');
 }finally{db.close();}
});

test('R01-6 待办暂停：0 天与 7 学习日、优先度 0/8 保留、旧间隔次数不延续、牌组保留、会话暂停一致',async()=>{
 const db=repo();let now=base;
 try{
  const service=await serviceOf(db,()=>now,{newCardWaitDays:0}),folder=db.create({kind:'folder',title:'暂停待办'}).node;
  const custom=db.zones.createContainer('review','暂停自定义牌组');
  await service.hierarchyChanged();
  const card=cloze(db,service,folder.id,'手动暂停卡');
  service.setPriority(card.id,8);
  db.zones.moveCards('review',[card.id],custom);
  service.setEnabled(card.id,true);
  grade(service,service.start(),4);
  const reviewBefore=minimal(db,card.id).review;
  db.query('UPDATE reading_state SET interval_ms=?,reps=?,last_read_at=? WHERE node_id=?').run(5*86400000,3,now-1000,card.id);
  now+=60000;
  service.setEnabled(card.id,false);
  assertPausedAtWait(db,card.id,dayStart(now,4),{priority:8,review:{state:reviewBefore.state},deck:custom});
  assert.equal(Number(snap(db,card.id).review.due_at),Number(reviewBefore.due_at),'暂停不改原复习到期');

  const config=service.config();
  await service.saveConfig({settings:{...config.settings,newCardWaitDays:7},shortcuts:config.shortcuts});
  const other=cloze(db,service,folder.id,'七日暂停卡');
  service.setPriority(other.id,0);
  service.setEnabled(other.id,true);
  grade(service,service.start(),4);
  now=Number(snap(db,other.id).review.due_at)+60000;
  const open=service.start();
  assert.equal(open.item?.id,other.id);
  const paused=service.pauseActive({sessionId:open.sessionId,token:open.item.token,revision:open.item.revision});
  assert.ok(paused.change);
  assertPausedAtWait(db,other.id,studyDay(now,4,7),{priority:0});
  assert.equal(snap(db,other.id).review.review_deck_id,'review-deck:default');
  service.undoPause(paused.change,open.sessionId);
  assert.equal(Number(snap(db,other.id).review.enabled),1);
  assert.equal(Number(snap(db,other.id).reading.enabled),0);
 }finally{db.close();}
});

test('R01-7 leech 暂停与只标注两分支；暂停采用全局等待日并保留牌组/优先度/记忆；撤销重来恢复状态与标签',async()=>{
 const db=repo();let now=base;
 try{
  const service=await serviceOf(db,()=>now,{newCardWaitDays:7,leechThreshold:1,leechAction:'suspend'}),folder=db.create({kind:'folder',title:'leech待办'}).node;
  const custom=db.zones.createContainer('review','leech自定义牌组');
  await service.hierarchyChanged();
  const card=cloze(db,service,folder.id,'leech卡');
  service.setPriority(card.id,8);
  db.zones.moveCards('review',[card.id],custom);
  service.setEnabled(card.id,true);
  let open=service.start();grade(service,open,4);
  now=Number(snap(db,card.id).review.due_at);
  const before=minimal(db,card.id);
  open=service.start();assert.equal(open.item?.id,card.id);
  const reviewLogBefore=db.query('SELECT count(*) n FROM review_log WHERE node_id=?').get(card.id).n;
  grade(service,open,1);
  const paused=minimal(db,card.id);
  assert.ok(service.cardInfo({id:card.id}).tags.includes('leech'));
  assert.equal(Number(paused.review.enabled),0);
  assert.equal(Number(paused.reading.enabled),1);
  assert.equal(Number(paused.reading.due_at),studyDay(now,4,7));
  assert.equal(Number(paused.reading.interval_ms),0);
  assert.equal(Number(paused.reading.reps),0);
  assert.equal(paused.reading.last_read_at,null);
  assert.equal(paused.priority,8);
  assert.equal(paused.review.review_deck_id,custom);
  assert.notEqual(paused.review.state,before.review.state,'保留本次重来的复习记忆状态');
  assert.equal(Number(db.query('SELECT count(*) n FROM review_log WHERE node_id=?').get(card.id).n),Number(reviewLogBefore)+1);

  const undone=service.undo();
  assert.ok(undone);
  const restored=minimal(db,card.id);
  assert.equal(Number(restored.review.enabled),1);
  assert.equal(Number(restored.reading.enabled),0);
  assert.equal(restored.review.state,before.review.state);
  assert.equal(Number(restored.review.due_at),Number(before.review.due_at));
  assert.equal(restored.review.review_deck_id,custom);
  assert.equal(restored.priority,8);
  assert.equal(service.cardInfo({id:card.id}).tags.includes('leech'),false,'撤销后移除本次 leech 标签');
  assert.notEqual(db.query('SELECT undone_at FROM review_log WHERE node_id=? ORDER BY reviewed_at DESC LIMIT 1').get(card.id).undone_at,null);
  service.stop();
  service.setEnabled(card.id,false);

  // 只标注不暂停：留在复习按 FSRS 排程
  const config=service.config();
  await service.saveConfig({settings:{...config.settings,newCardWaitDays:0,leechThreshold:1,leechAction:'tag'},shortcuts:config.shortcuts});
  const tagCard=cloze(db,service,folder.id,'只标注卡');
  service.setEnabled(tagCard.id,true);
  open=service.start();grade(service,open,4);
  now=Number(snap(db,tagCard.id).review.due_at);
  open=service.start();assert.equal(open.item?.id,tagCard.id);
  const tagBefore=minimal(db,tagCard.id);
  grade(service,open,1);
  const tagged=minimal(db,tagCard.id);
  assert.ok(service.cardInfo({id:tagCard.id}).tags.includes('leech'));
  assert.equal(Number(tagged.review.enabled),1,'只标注分支不暂停复习');
  assert.equal(Number(tagged.reading.enabled),0,'只标注分支不启用待办');
  assert.equal(Number(tagged.reading.due_at),Number(tagBefore.reading.due_at),'只标注不改待办排程');
  assert.notEqual(tagged.review.state,tagBefore.review.state,'只标注仍按 FSRS 排程');
  service.undo();
  const tagUndone=minimal(db,tagCard.id);
  assert.equal(tagUndone.review.state,tagBefore.review.state);
  assert.equal(Number(tagUndone.review.enabled),1);
  assert.equal(service.cardInfo({id:tagCard.id}).tags.includes('leech'),false);
 }finally{db.close();}
});

test('R01-8 三入口共用同一后端规则：待办会话按钮、右键单卡、浏览批量均保留牌组并按选择分支',async()=>{
 const db=repo();let now=base;
 try{
  const service=await serviceOf(db,()=>now,{newCardWaitDays:0}),folder=db.create({kind:'folder',title:'入口统一'}).node;
  const custom=db.zones.createContainer('review','入口牌组');
  await service.hierarchyChanged();
  const make=async title=>{
   const card=await learnedCard(db,service,()=>now,title,{folderId:folder.id,deckId:custom});
   service.setEnabled(card.id,false);
   return card;
  };
  // 1) 待办会话按钮/快捷键 -> enrollReadingCard
  const a=await make('会话入口');
  const reading=service.startDeck(folder.id,'reading');
  assert.equal(reading.item?.id,a.id);
  const enrolled=service.enrollReading({sessionId:reading.sessionId,token:reading.item.token,revision:reading.item.revision,id:a.id,memoryMode:'preserve'});
  assert.ok(enrolled.change);
  assert.equal(service.nodeState(a.id).reviewEnabled,true);
  assert.equal(snap(db,a.id).review.review_deck_id,custom);
  const undone=service.undoReadingEnrollment(enrolled.change,reading.sessionId);
  assert.ok(undone);
  assert.equal(service.nodeState(a.id).reviewEnabled,false);
  assert.equal(service.nodeState(a.id).pushEnabled,true);
  assert.equal(snap(db,a.id).review.review_deck_id,custom);
  // 2) 右键单卡 -> setEnabled
  const b=await make('右键入口');
  const bChange=service.setEnabled(b.id,true,'preserve');
  assert.equal(service.nodeState(b.id).reviewEnabled,true);
  assert.equal(snap(db,b.id).review.review_deck_id,custom);
  service.restoreEnabledBatch([bChange],true);
  assert.equal(service.nodeState(b.id).reviewEnabled,false);
  // 3) 浏览批量 -> setEnabledBatch(decisions)
  const c=await make('浏览批量');
  const preview=service.previewEnrollment([c.id]);
  assert.deepEqual(preview.choiceIds,[c.id]);
  const changes=service.setEnabledBatch([c.id],true,{[c.id]:'new'});
  assert.equal(changes.length,1);
  assert.equal(service.nodeState(c.id).reviewEnabled,true);
  assert.equal(JSON.parse(snap(db,c.id).review.state).lastReviewAt,null);
  assert.equal(snap(db,c.id).review.review_deck_id,custom);
  service.restoreEnabledBatch(changes,true);
  assert.equal(service.nodeState(c.id).reviewEnabled,false);
  assert.notEqual(JSON.parse(snap(db,c.id).review.state).lastReviewAt,null);
 }finally{db.close();}
});

test('R01-9 Worker 校验：分类动作、缺少决定拒绝且零写入、显式决定生效并可撤销',{timeout:15000},async()=>{
 const root=mkdtempSync(join(os.tmpdir(),'r01-worker-'));roots.push(root);
 const worker=new Worker(resolve('dist/worker.cjs'),{workerData:{libraryDir:join(root,'library'),trashDir:join(root,'trash'),locale:'en'}});
 const client=new DatabaseClient(worker,()=>{});
 try{
  await client.ready;
  const {node:folder}=await client.request('create',{kind:'folder',title:'Worker'});
  const {node:card}=await client.request('create',{kind:'cloze',parentId:folder.id,title:'Card',content:'Question',answer:'Answer'});
  await client.request('save',{id:card.id,revision:card.revision,content:'Question',answer:'Answer'});
  const state=()=>client.request('nodeStudy',{id:card.id});
  assert.deepEqual(await client.request('previewStudyEnrollment',{ids:[card.id]}),{total:1,direct:1,needChoice:0,choiceIds:[]});
  await assert.rejects(client.request('previewStudyEnrollment',{ids:'bad'}));
  // 建立已学暂停卡
  await client.request('setStudyEnabled',{id:card.id,enabled:true});
  const open=await client.request('reviewStart',{folderId:folder.id,mode:'cards'});
  await client.request('reviewGrade',{sessionId:open.sessionId,token:open.item.token,revision:open.item.revision,rating:4});
  const due=await client.request('reviewRefresh',{mode:'cards'});
  if(due?.item?.id===card.id)await client.request('reviewGrade',{sessionId:due.sessionId,token:due.item.token,revision:due.item.revision,rating:1});
  await client.request('setStudyEnabled',{id:card.id,enabled:false});
  assert.equal((await state()).reviewEnabled,false);
  assert.equal((await state()).pushEnabled,true);
  const preview=await client.request('previewStudyEnrollment',{ids:[card.id]});
  assert.equal(preview.needChoice,1);
  const before=await client.request('cardInfo',{id:card.id});
  await assert.rejects(client.request('setStudyEnabled',{id:card.id,enabled:true}));
  await assert.rejects(client.request('setStudyEnabledBatch',{ids:[card.id],enabled:true}));
  await assert.rejects(client.request('setStudyEnabledBatch',{ids:[card.id],enabled:true,decisions:{[card.id]:'invalid'}}));
  assert.equal((await state()).reviewEnabled,false,'拒绝后零写入');
  assert.equal((await client.request('cardInfo',{id:card.id})).reviewEnabled,before.reviewEnabled);
  const batch=await client.request('setStudyEnabledBatch',{ids:[card.id],enabled:true,decisions:{[card.id]:'preserve'}});
  assert.equal(batch.length,1);
  assert.equal((await state()).reviewEnabled,true);
  await client.request('restoreStudyEnabledBatch',{changes:batch});
  assert.equal((await state()).reviewEnabled,false);
  const resetBatch=await client.request('setStudyEnabledBatch',{ids:[card.id],enabled:true,decisions:{[card.id]:'new'}});
  assert.equal(resetBatch.length,1);
  assert.equal((await state()).reviewEnabled,true);
  await client.request('restoreStudyEnabledBatch',{changes:resetBatch});
  assert.equal((await state()).reviewEnabled,false);
 }finally{await client.close();}
});

test('空白检测卡创建、复习改型及取消留存按进入待办时的首次等待计算，撤销改型保留复习', async () => {
  const db = repo();
  let now = base;
  try {
    const service = await serviceOf(db, () => now, { newCardWaitDays: 0 });
    const parent = db.create({ kind: 'folder', title: '首次等待' }).node.id;
    const held = cloze(db, service, parent, '留存来源', '', '');
    assert.equal(snap(db, held.id).reading.due_at, now);
    service.setEnabled(held.id, true);
    service.setHold(held.id, true);
    service.changeKind(held.id, 'material');
    const cfg = service.config();
    await service.saveConfig({ ...cfg, settings: { ...cfg.settings, newCardWaitDays: 7 } });
    now += 2 * 86400000;
    const due = studyDay(now, 4, 7);
    service.setHold(held.id, false);
    assertPausedAtWait(db, held.id, due, {});
    const active = cloze(db, service, parent, '直接改型', '', '');
    assert.equal(snap(db, active.id).reading.due_at, due);
    service.setEnabled(active.id, true);
    now += 86400000;
    const undo = service.changeKind(active.id, 'topic').kindChangeUndo;
    assertPausedAtWait(db, active.id, studyDay(now, 4, 7), {});
    service.undoChangeKind(undo);
    assert.equal(service.nodeState(active.id).reviewEnabled, true);
    assert.equal(service.nodeState(active.id).pushEnabled, false);
    assert.equal(service.start(parent, 'reading').item, null);
    service.stop('reading');
    now = due;
    assert.equal(service.start(parent, 'reading').item?.id, held.id);
  } finally {
    db.close();
  }
});

test('复习重置历史兼容两种操作名，保留同组加入与普通暂停记录', async () => {
  const db = repo();
  try {
    const service = await serviceOf(db, () => base);
    const folderId = db.create({ kind: 'folder', title: '历史' }).node.id;
    await service.hierarchyChanged();
    const { id } = await learnedCard(db, service, () => base, '检测卡', { folderId });
    service.setEnabled(id, false);
    service.setEnabled(id, true, 'new');
    const rows = db.query("SELECT event_id,after_state FROM study_operations WHERE node_id=? AND session_id='sync-schedule-v1'").all(id)
      .map(row => ({ id: row.event_id, body: JSON.parse(row.after_state), details: JSON.parse(JSON.parse(row.after_state).details) }));
    const reset = rows.find(row => row.details.operation === 'reset-review-data');
    assert.ok(reset?.details.groupId);
    const enroll = rows.find(row => row.details.operation === 'enroll-review' && row.details.groupId === reset.details.groupId);
    const pause = rows.find(row => row.details.operation === 'pause-todo');
    assert.ok(enroll && pause);
    for (const operation of ['reset-review-data', 'reset-review']) {
      const body = { ...reset.body, details: JSON.stringify({ ...reset.details, operation }) };
      db.query('UPDATE study_operations SET after_state=? WHERE event_id=?').run(JSON.stringify(body), reset.id);
      const history = service.cardInfo({ id }).history;
      const label = event => history.find(entry => entry.id === event.id)?.label;
      assert.equal(label(reset), '重置卡片复习数据');
      assert.equal(label(enroll), '加入复习');
      assert.equal(label(pause), '待办暂停');
    }
  } finally {
    db.close();
  }
});
