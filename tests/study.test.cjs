const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,mkdirSync}=require('node:fs'),os=require('node:os');
const {join,resolve}=require('node:path');
const {Repository,StudyService,DEFAULT_SETTINGS,DEFAULT_SHORTCUTS,normalizeSettings,normalizeShortcuts,shortcutFromEvent,retentionReport,CardRelations,constrainedFuzzBounds,studyDayInterval}=require('../dist/storage-test.cjs');
// 单测按「学习卡必须等到点」的语义编写；学习提前限制默认 20 会让这些断言失效，测试里统一关掉，另有一条用例单独验证它。
DEFAULT_SETTINGS.learnAheadMinutes=0;DEFAULT_SETTINGS.directoryDispersion=false;DEFAULT_SETTINGS.learningStepFuzz=false;DEFAULT_SETTINGS.reviewFuzz=false;
const parent=os.tmpdir();mkdirSync(parent,{recursive:true});
const base=Date.now()+60000;
function repo(){return new Repository(mkdtempSync(join(parent,'study-')));}
function folder(db,title='资料'){return db.create({kind:'folder',title}).node;}
function ready(db,service,parentId,kind='cloze',title='重名:/?*',content='问题 $x+1$',answer='答案'){
 const node=db.create({parentId,kind,title}).node;
 db.save({id:node.id,revision:0,content,answer:kind==='cloze'?answer:''});service.register(node.id);if(kind==='cloze'&&content.trim()&&answer.trim())service.setEnabled(node.id,true);service.invalidate();return db.getNode(node.id);
}
async function serviceWithSteps(db,now){const s=await StudyService.create(db,now),c=s.config();await s.saveConfig({settings:{...c.settings,enableShortTerm:true},shortcuts:c.shortcuts});return s;}
function grade(service,snapshot,rating){return service.grade({sessionId:snapshot.sessionId,token:snapshot.item.token,revision:snapshot.item.revision,rating});}
function read(service,snapshot,action){return service.grade({sessionId:snapshot.sessionId,token:snapshot.item.token,revision:snapshot.item.revision,action});}

test('搁置在复习和待办里推进一张，撤销还原期限并重新显示原卡',async()=>{
 const db=repo(),now=base;
 try{
  const study=await StudyService.create(db,()=>now),deck=folder(db);await study.hierarchyChanged();
  for(const [mode,kind,table] of [['cards','cloze','review_cards'],['reading','topic','reading_state']]){
   const first=ready(db,study,deck.id,kind,'第一张'),second=ready(db,study,deck.id,kind,'第二张');
   const open=study.startDeck(deck.id,mode);assert.equal(open.item.id,first.id);
   const due=()=>db.query('SELECT due_at FROM '+table+' WHERE node_id=?').get(first.id).due_at;
   const before=due();
   const {change,study:next}=study.buryActive({sessionId:open.sessionId,token:open.item.token,revision:open.item.revision});
   assert.equal(next.item.id,second.id);assert.equal(next.completed,open.completed);
    assert.equal(due(),before);
    assert.ok(Number(db.query('SELECT buried_until FROM '+table+' WHERE node_id=?').get(first.id).buried_until)>now);
   assert.equal(study.nodeState(first.id).buried,true);
   assert.throws(()=>study.buryActive({sessionId:open.sessionId,token:open.item.token,revision:open.item.revision}),/已经提交/);
   const restored=study.undoBury(change,open.sessionId);
   assert.equal(restored.item.id,first.id);assert.equal(due(),before);assert.equal(study.nodeState(first.id).buried,false);
   const following=mode==='cards'?grade(study,restored,3):read(study,restored,'read');
   assert.equal(following.item.id,second.id);
  }
 }finally{db.close();}
});

test('取消待办暂停回到复习会重置 leech 的 lapses 但保留标签；牌组待办按 reading 打开',async()=>{
 const db=repo();const now=base;
 try{
  const service=await StudyService.create(db,()=>now),deck=folder(db);await service.hierarchyChanged();
  const target=ready(db,service,deck.id);
  const state=JSON.parse(db.query('SELECT state FROM review_cards WHERE node_id=?').get(target.id).state);
  db.query('UPDATE review_cards SET enabled=0,state=? WHERE node_id=?').run(JSON.stringify({...state,state:2,lapses:5}),target.id);
  db.query('INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?,?)').run(target.id,'leech');
  db.query('UPDATE reading_state SET enabled=1 WHERE node_id=?').run(target.id);
  service.setEnabled(target.id,true);
  assert.equal(db.query('SELECT enabled FROM review_cards WHERE node_id=?').get(target.id).enabled,1);
  assert.ok(db.query("SELECT 1 FROM node_tags WHERE node_id=? AND tag='leech'").get(target.id),'leech 标签保留');
  assert.equal(JSON.parse(db.query('SELECT state FROM review_cards WHERE node_id=?').get(target.id).state).lapses,0,'leech 的 lapses 归零');
  const reading=service.startDeck(deck.id,'reading');assert.equal(reading.mode,'reading');
 }finally{db.close();}
});

test('待办暂停撤销遇到新排程时保留新状态并重新暂停，不抛错误',async()=>{
 const db=repo();const now=base;
 try{
  const service=await StudyService.create(db,()=>now),deck=folder(db);await service.hierarchyChanged();
  const target=ready(db,service,deck.id);const open=service.startDeck(deck.id,'cards');
  const paused=service.pauseActive({sessionId:open.sessionId,token:open.item.token,revision:open.item.revision});
  assert.equal(db.query('SELECT enabled FROM review_cards WHERE node_id=?').get(target.id).enabled,0);
  // 模拟暂停后另一端写入了更新的排程：当前状态已不是撤销快照。
  db.query('UPDATE review_cards SET enabled=1,revision=revision+1 WHERE node_id=?').run(target.id);
  const restored=service.undoPause(paused.change,open.sessionId);
  assert.equal(restored.pauseUndoStale,true);
  assert.equal(db.query('SELECT enabled FROM review_cards WHERE node_id=?').get(target.id).enabled,0,'仍保持待办暂停');
  assert.equal(db.query('SELECT enabled FROM reading_state WHERE node_id=?').get(target.id).enabled,1,'仍保留待办');
 }finally{db.close();}
});

test('待办暂停和返回复习会进复习记录，但这两行没有评分',async()=>{
 const db=repo();const now=base;
 try{
  const service=await StudyService.create(db,()=>now),deck=folder(db);await service.hierarchyChanged();
  const target=ready(db,service,deck.id);
  grade(service,service.start(),3);service.stop();
  const graded=JSON.parse(db.query('SELECT state FROM review_cards WHERE node_id=?').get(target.id).state);
  assert.ok(Number(graded.reps)>0,'复习过一次');
  service.setEnabled(target.id,false);
  service.setEnabled(target.id,true);
  const fresh=db.query('SELECT state,stage FROM review_cards WHERE node_id=?').get(target.id);
  const freshState=JSON.parse(fresh.state);
  assert.equal(Number(freshState.reps||0),Number(graded.reps||0),'次数保留');
  assert.equal(Number(freshState.stability||0),Number(graded.stability||0),'稳定性保留');
  assert.equal(Number(freshState.difficulty||0),Number(graded.difficulty||0),'难度保留');
  const info=service.cardInfo({id:target.id});
  const reviews=info.history.filter(row=>row.kind==='review');
  const events=info.history.filter(row=>row.kind==='event');
  assert.equal(reviews.length,1,'真实评分记录保留');
  assert.equal(reviews[0].rating,3,'历史里的评分不变');
  const labels=events.map(row=>row.label);
  assert.ok(labels.includes('待办暂停'),'待办暂停进记录：'+labels.join('/'));
  assert.ok(labels.includes('返回复习'),'返回复习进记录：'+labels.join('/'));
  assert.ok(events.every(row=>row.rating===null),'排程事件不带评分');
  assert.equal(info.total,info.history.length,'总数要包含排程事件');
 }finally{db.close();}
});

test('leech 属性后面带累计重来次数，撤销的评分不计',async()=>{
 const db=repo();let now=base;
 try{
  const service=await StudyService.create(db,()=>now),deck=folder(db);await service.hierarchyChanged();
  const target=ready(db,service,deck.id);
  grade(service,service.start(),1);
  now+=30*60*1000;
  const second=service.refresh();
  assert.equal(second?.item?.id,target.id,'这张卡又回到队列');
  grade(service,second,1);
  assert.equal(service.leechLapses(target.id),2,'两次重来');
  assert.equal(service.cardInfo({id:target.id}).leechCount,2,'卡片信息也带次数');
  service.undo();
  assert.equal(service.leechLapses(target.id),1,'撤销后少一次');
  service.stop();
 }finally{db.close();}
});

test('卡片属性里删掉 hold / buried 标签会连带恢复队列状态',async()=>{
 const db=repo();const now=base;
 try{
  const service=await StudyService.create(db,()=>now),deck=folder(db);await service.hierarchyChanged();
  const target=ready(db,service,deck.id);
  const state=id=>db.query('SELECT enabled,due_at FROM review_cards WHERE node_id=?').get(id);
  const push=id=>db.query('SELECT enabled,due_at FROM reading_state WHERE node_id=?').get(id);
  // 留存判断：删标签＝退出暂存点，按加入前来源（原为复习中）恢复复习
  service.setHold(target.id,true);
  assert.equal(Number(state(target.id).enabled),0);assert.equal(Number(push(target.id).enabled),0);
  service.setCardTag(target.id,'hold',false);
  assert.equal(db.query("SELECT 1 FROM node_tags WHERE node_id=? AND tag='hold'").get(target.id),undefined,'hold 标签删掉');
  assert.equal(Number(state(target.id).enabled),1,'回到复习');
  assert.equal(Number(push(target.id).enabled),0,'保持不开启待办');
  // 搁置：删标签＝取消搁置，到期时间拉回现在
  service.bury(target.id);
  assert.ok(db.query("SELECT 1 FROM node_tags WHERE node_id=? AND tag='buried'").get(target.id));
  assert.ok(Number(db.query('SELECT buried_until FROM review_cards WHERE node_id=?').get(target.id).buried_until)>now,'搁置到下个日切点');
  service.setCardTag(target.id,'buried',false);
  assert.equal(db.query("SELECT 1 FROM node_tags WHERE node_id=? AND tag='buried'").get(target.id),undefined,'buried 标签删掉');
  assert.ok(Number(state(target.id).due_at)<=now,'到期时间拉回现在');
  // leech 只是标签，删了不影响排程
  const due=Number(state(target.id).due_at);
  service.setCardTag(target.id,'leech',true);
  service.setCardTag(target.id,'leech',false);
  assert.equal(Number(state(target.id).due_at),due,'删 leech 不动排程');
 }finally{db.close();}
});

test('record forgotten works outside review on a card whose next review is in the future',async()=>{
 const db=repo();let now=base;
 try{
  const service=await StudyService.create(db,()=>now),deck=folder(db);
  const target=ready(db,service,deck.id);
  grade(service,service.start(),3);
  service.stop();
  const before=db.query('SELECT state,due_at FROM review_cards WHERE node_id=?').get(target.id);
  now++;
  assert.ok(before.due_at>now);
  const id=service.recordForgotten(target.id);
  assert.equal(db.query('SELECT rating FROM review_log WHERE event_id=?').get(id).rating,1);
  service.undo(id);
  assert.deepEqual(db.query('SELECT state,due_at FROM review_cards WHERE node_id=?').get(target.id),before);
  const history=db.query('SELECT * FROM review_log WHERE node_id=?').all(target.id);
  const reset=service.resetMemory(target.id);
  assert.equal(db.query('SELECT stage FROM review_cards WHERE node_id=?').get(target.id).stage,0);
  assert.deepEqual(db.query('SELECT * FROM review_log WHERE node_id=?').all(target.id),history);
  service.restoreEnabledBatch([reset]);
  assert.deepEqual(db.query('SELECT state,due_at FROM review_cards WHERE node_id=?').get(target.id),before);
 }finally{db.close();}
});

test('reading priority zero reaches the candidate pool even after 500 earlier due cards',async()=>{
 const db=repo();
 try{
  const service=await StudyService.create(db,()=>base),f=folder(db);
  const parent=ready(db,service,f.id,'topic','父主题');
  const inherited=ready(db,service,parent.id,'material','继承优先级');
  const override=ready(db,service,parent.id,'material','显式普通优先级');
  const future=ready(db,service,f.id,'topic','尚未到期');
  service.setPriority(parent.id,0);service.setPriority(override.id,1);service.setPriority(future.id,0);
  service.setPushEnabled(parent.id,false);
  db.transaction(()=>{
   for(let i=0;i<500;i++)ready(db,service,f.id,'topic','普通 '+i);
   db.query('UPDATE reading_state SET due_at=? WHERE node_id NOT IN (?,?)').run(base-1000,inherited.id,future.id);
   db.query('UPDATE reading_state SET due_at=? WHERE node_id=?').run(base+1000,future.id);
  });
  assert.equal(service.start(null,'reading').item.id,inherited.id);
 }finally{db.close();}
});

test('Anki retention excludes previews and counts previous intervals stored in seconds',async()=>{
 const db=repo();
 try{
  const f=folder(db),card=db.create({kind:'cloze',parentId:f.id,title:'导入卡'}).node;
  const insert=db.query(`INSERT INTO review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details)
   VALUES(?,?,?,3,'anki:historical','null','null',?)`);
  for(const [id,type,factor,lastIvl] of [['preview',3,0,3],['manual',4,2500,3],['seconds',2,2500,-86400],['short',2,2500,-86399]])
   insert.run(id,card.id,base-1000,JSON.stringify({anki:{type,factor,lastIvl}}));
  insert.run('young',card.id,base-2000,JSON.stringify({anki:{type:2,factor:2500,lastIvl:7}}));
  insert.run('mature',card.id,base-3000,JSON.stringify({anki:{type:2,factor:2500,lastIvl:30}}));
  await StudyService.create(db,()=>base);
  const report=retentionReport(db,{now:base});
  assert.equal(report.overall.total,3);
  assert.equal(report.byInterval.young.total,2);
  assert.equal(report.byInterval.mature.total,1);
 }finally{db.close();}
});

test('retention report uses the configured study boundary independently of midnight',async()=>{
 const db=repo(),previousTz=process.env.TZ;
 try{
  process.env.TZ='Asia/Shanghai';
  const f=folder(db),card=db.create({kind:'cloze',parentId:f.id,title:'测试'}).node;
  const insert=db.query(`INSERT INTO review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state)
   VALUES(?,?,?,3,'fixture',?,'{}')`);
  for(const [id,time] of [['before','2026-11-12T05:59:59.999Z'],['after','2026-11-12T07:00:00Z']]){
   insert.run(id,card.id,Date.parse(time),JSON.stringify({lastReviewAt:'2026-11-09T00:00:00Z'}));
  }
  await StudyService.create(db,()=>base);
  const at=Date.parse('2026-11-12T10:00:00Z');
  assert.equal(retentionReport(db,{now:at},0).periods.find(p=>p.key==='today').total,2);
  const report=retentionReport(db,{now:at},6);
  assert.equal(report.periods.find(period=>period.key==='today').total,1);
  assert.equal(report.periods.find(period=>period.key==='yesterday').total,1);
 }finally{
  if(previousTz===undefined)delete process.env.TZ;else process.env.TZ=previousTz;
  db.close();
 }
});

test('settings validate ranges and shortcut conflicts while keeping disjoint review keys',()=>{
 assert.deepEqual(normalizeSettings(null),DEFAULT_SETTINGS);assert.deepEqual(normalizeShortcuts(null),DEFAULT_SHORTCUTS);
 assert.equal(normalizeSettings({}).showHardRating,false);
 assert.equal(normalizeSettings({}).showEasyRating,false);
 assert.equal(normalizeSettings({showEasyRating:true}).showEasyRating,true);
 assert.throws(()=>normalizeSettings({...DEFAULT_SETTINGS,desiredRetention:1}),/范围/);
 assert.throws(()=>normalizeShortcuts({extract:'Alt+S'}),/重复/);
 assert.throws(()=>normalizeShortcuts({showAnswer:'Alt+A'}),/重复/);
 assert.throws(()=>normalizeShortcuts({search:'A'}),/组合键/);
 assert.throws(()=>normalizeShortcuts({good:'Escape'}),/保留/);
 assert.equal(normalizeShortcuts({extract:'ctrl+shift+a'}).extract,'Ctrl+Shift+A');
 assert.equal(normalizeShortcuts({good:'2',hard:'3'}).good,'2');
 const oldCreationKeys={extract:'Alt+A',blank:'Alt+D'};
 const upgraded=normalizeShortcuts(oldCreationKeys,true);
 assert.equal(upgraded.extract,'Alt+D');
 assert.equal(upgraded.blank,'Alt+A');
 assert.equal(normalizeShortcuts({...oldCreationKeys,creationShortcutVersion:1},true).blank,'Alt+D');
 assert.equal(normalizeShortcuts({extract:'Alt+Q',blank:'Alt+D'},true).extract,'Alt+Q');
 assert.equal(normalizeShortcuts({editCard:'Alt+E'}).editCard,'Alt+F','编辑键从 Alt+E 迁到 Alt+F');
 assert.equal(normalizeShortcuts({editCard:'Ctrl+E'}).editCard,'Ctrl+E','用户自己改过的不动');
 assert.equal(normalizeShortcuts({extract:'Alt+Q',blank:'Alt+D',search:'Alt+A'},true).blank,'');
 const readingShortcuts=normalizeShortcuts({readDone:'1',readLater:'2',readSoon:'3',readDismiss:'4',enrollCard:'5'});
 assert.deepEqual(['readDone','readLater','readSoon','readDismiss','enrollCard'].map(key=>readingShortcuts[key]),
   ['Alt+1','Alt+2','Alt+3','Alt+4','Alt+5']);
 assert.equal(normalizeShortcuts({readLater:'Alt+9'}).readLater,'Alt+9');
 const buryShortcuts=normalizeShortcuts({buryCard:'='});
 assert.equal(buryShortcuts.buryCard,'=');
 assert.equal(buryShortcuts.buryReadingCard,'Alt+=');
 assert.throws(()=>normalizeShortcuts({buryReadingCard:'='}),/组合键/);
 assert.equal(normalizeShortcuts({search:'Alt+1'}).readDone,'');
 assert.equal(normalizeShortcuts({extract:''}).extract,'');
 assert.equal(normalizeShortcuts({deleteCard:''}).deleteCurrentCard,'Ctrl+Delete');
 assert.equal(normalizeShortcuts({deleteCard:'Ctrl+Shift+Delete'}).deleteCurrentCard,'Ctrl+Shift+Delete');
 assert.equal(normalizeShortcuts({deleteCurrentCard:''}).deleteCurrentCard,'');
 assert.equal(normalizeShortcuts({search:'Ctrl+Delete'}).deleteCurrentCard,'');
 assert.equal(normalizeShortcuts({}).clearDirectorySelection,'Alt+0');
 assert.equal(normalizeShortcuts({search:'Alt+0'}).clearDirectorySelection,'');
 assert.throws(()=>normalizeShortcuts({search:'Alt+0',clearDirectorySelection:'Alt+0'}),/重复/);
 assert.equal(shortcutFromEvent({code:'Comma',key:'<',ctrlKey:true,shiftKey:true,altKey:false,metaKey:false}),'Ctrl+Shift+,');
});

test('all four ratings match the official FSRS-7 scheduler, short steps and changed retention persist',async()=>{
 const {DefaultScheduler}=await import('ts-fsrs'),db=repo();let now=base;
 try{
  const service=await serviceWithSteps(db,()=>now),f=folder(db);
   // 这条用例要求与官方调度器逐字段一致，所以关掉负载均衡（它会有意把 dueAt 往后挪几天）。
   {const c=service.config();await service.saveConfig({settings:{...c.settings,fsrsVersion:'FSRS-7',loadBalance:false},shortcuts:c.shortcuts});}
  const oracle=await DefaultScheduler({version:'FSRS-7',desiredRetention:.9,maximumInterval:36500,enableShortTerm:true,enableFuzz:false,
   learningSteps:['1m','10m'],relearningSteps:['10m'],allowModelOverride:false});
  const alignDay=ms=>{const d=new Date(ms);d.setUTCHours(4,0,0,0);if(d.getTime()>ms)d.setUTCDate(d.getUTCDate()-1);return d.getTime();};
  // 只使用官方调度器的 scheduledDays 与测试自有的日切计算，独立校验持久化算法字段。
  const appendAlgorithmFields=card=>{
   if(card.state!==2)return;
   card.algorithmIntervalDays=card.scheduledDays;
   card.algorithmRoundedDays=Math.min(36500,Math.max(1,Math.round(card.scheduledDays)));
   const due=new Date(alignDay(now));due.setUTCDate(due.getUTCDate()+card.algorithmRoundedDays);
   card.algorithmDueAt=due.toISOString();
  };
  for(const rating of [1,2,3,4]){
   const node=ready(db,service,f.id),snapshot=service.start(f.id,'cards');assert.equal(snapshot.item.id,node.id);
   const before=JSON.parse(db.query('SELECT state FROM review_cards WHERE node_id=?').get(node.id).state);
   const hydrate={...before,stability:before.stability??0,stabilityFast:before.stabilityFast??before.stability??0,difficulty:before.difficulty??0,dueAt:new Date(before.dueAt),lastReviewAt:null};
   const expected=oracle.review({card:hydrate,grade:rating,now:new Date(now)}).card;
   const dayLearning=(expected.state===1||expected.state===3)&&expected.dueAt.getTime()>=alignDay(now)+86400000;
   expected.dayLearning=dayLearning?1:0;
   const reviewDue=new Date(alignDay(now));reviewDue.setUTCDate(reviewDue.getUTCDate()+Math.max(1,Math.round(expected.scheduledDays)));
   const expectedDue=expected.state===2?reviewDue.getTime():dayLearning?alignDay(expected.dueAt.getTime()):expected.dueAt.getTime();
   expected.finalIntervalDays=expected.state===2||dayLearning
     ?Math.round((alignDay(expectedDue)-alignDay(now))/86400000):(expectedDue-now)/86400000;
   if(expected.state===2||dayLearning)expected.dueAt=new Date(expectedDue);
   assert.equal(snapshot.item.preview.find(p=>p.rating===rating).dueAt,expectedDue);
   grade(service,snapshot,rating);
   const stored=db.query('SELECT * FROM review_cards WHERE node_id=?').get(node.id);
   appendAlgorithmFields(expected);
   assert.deepEqual(JSON.parse(stored.state),JSON.parse(JSON.stringify(expected)));
   assert.equal(Number(stored.due_at),expectedDue,'库里 due_at 也要和状态 JSON 对齐');
   assert.equal(stored.algorithm_version,'ts-fsrs/6.0.0:FSRS-7');
  }
  assert.equal(db.query('SELECT count(*) n FROM review_log').get().n,4);
  const config=service.config();await service.saveConfig({settings:{...config.settings,enableShortTerm:false,desiredRetention:.95},shortcuts:config.shortcuts});
  const node=ready(db,service,f.id),snapshot=service.start(f.id,'cards');assert.equal(snapshot.item.id,node.id);
  const direct=await DefaultScheduler({version:'FSRS-7',desiredRetention:.95,enableShortTerm:false,learningSteps:[],relearningSteps:[],allowModelOverride:false,enableFuzz:false});
  const directBefore=JSON.parse(db.query('SELECT state FROM review_cards WHERE node_id=?').get(node.id).state);
  const expected=direct.review({card:{...directBefore,dueAt:new Date(directBefore.dueAt),lastReviewAt:null},grade:3,now:new Date(now)}).card;
  const directDayLearning=(expected.state===1||expected.state===3)&&expected.dueAt.getTime()>=alignDay(now)+86400000;
  expected.dayLearning=directDayLearning?1:0;
  if(expected.state===2){
   const due=new Date(alignDay(now));due.setUTCDate(due.getUTCDate()+Math.max(1,Math.round(expected.scheduledDays)));expected.dueAt=due;
  }else if(directDayLearning)expected.dueAt=new Date(alignDay(expected.dueAt.getTime()));
  expected.finalIntervalDays=expected.state===2||directDayLearning
   ?Math.round((alignDay(expected.dueAt.getTime())-alignDay(now))/86400000):(expected.dueAt.getTime()-now)/86400000;
  grade(service,snapshot,3);
  appendAlgorithmFields(expected);
  assert.deepEqual(JSON.parse(db.query('SELECT state FROM review_cards WHERE node_id=?').get(node.id).state),JSON.parse(JSON.stringify(expected)));
  const data=db.dataDir;db.close();const reopened=new Repository(data),next=await StudyService.create(reopened,()=>now);
  assert.equal(next.config().settings.desiredRetention,.95);assert.equal(next.config().settings.enableShortTerm,false);
  assert.equal(reopened.query('SELECT count(*) n FROM review_log').get().n,5);reopened.close();
 }finally{try{db.close();}catch{}}
});

test('grading is idempotent, rejects stale revisions, and undo restores scheduling without changing content',async()=>{
 const db=repo();try{
  const service=await serviceWithSteps(db,()=>base),f=folder(db),node=ready(db,service,f.id);
  const initial=db.query('SELECT * FROM review_cards WHERE node_id=?').get(node.id),snapshot=service.start(f.id,'cards');
  assert.throws(()=>grade(service,{...snapshot,item:{...snapshot.item,revision:999}},3),/状态已改变/);
  const after=grade(service,snapshot,3);assert.equal(after.completed,1);assert.equal(service.counts()[f.id].learning,0,'学习提前限制为 0 时，尚未到点的学习卡不计入红色');assert.equal(service.counts()[f.id].fsrsDue,0);
  assert.equal(grade(service,snapshot,3).completed,1);assert.equal(db.query('SELECT count(*) n FROM review_log').get().n,1);
  const restored=service.undo(),row=db.query('SELECT * FROM review_cards WHERE node_id=?').get(node.id);
  assert.equal(row.state,initial.state);assert.equal(row.due_at,initial.due_at);assert.equal(restored.completed,0);
  assert.equal(service.counts()[f.id].new,1);assert.notEqual(restored.item.token,snapshot.item.token);
  assert.ok(db.query('SELECT undone_at FROM review_log').get().undone_at);assert.equal(db.getNode(node.id).content,node.content);
  grade(service,restored,4);assert.equal(db.query('SELECT count(*) n FROM review_log WHERE undone_at IS NULL').get().n,1);
  assert.throws(()=>db.undoCreation(node.id),/已有复习记录/);
 }finally{db.close();}
});

test('learning steps wait until due, then graduate and return to the green review count',async()=>{
 const db=repo();let now=base+2*3600000;try{
  const service=await serviceWithSteps(db,()=>now),f=folder(db),node=ready(db,service,f.id);
  let snapshot=service.start(f.id,'cards');snapshot=grade(service,snapshot,3);
  assert.equal(snapshot.item,null);assert.equal(snapshot.nextDueAt,now+600000);
  now+=600000;snapshot=service.refresh();assert.equal(snapshot.item.id,node.id);snapshot=grade(service,snapshot,3);
  const row=db.query('SELECT * FROM review_cards WHERE node_id=?').get(node.id);assert.equal(row.stage,2);assert.equal(snapshot.item,null);
  now=row.due_at;service.invalidate();assert.equal(service.counts()[f.id].review,1);assert.equal(service.refresh().item.id,node.id);
 }finally{db.close();}
});

test('Legacy reading intervals, inherited priority, later, soon, dismiss and undo are durable',async()=>{
 const db=repo();let now=base;try{
  const service=await serviceWithSteps(db,()=>now),f=folder(db),node=ready(db,service,f.id,'material');
  service.setPriority(f.id,9);assert.equal(service.nodeState(node.id).effectivePriority,9);
  let snapshot=service.start(f.id,'reading');snapshot=read(service,snapshot,'read');assert.equal(snapshot.item,null);
  let row=db.query('SELECT * FROM reading_state WHERE node_id=?').get(node.id);assert.equal(row.interval_ms,86400000);
  now=row.due_at;service.invalidate();snapshot=service.refresh();assert.equal(service.counts()[f.id].readingDue,1);assert.equal(service.counts()[f.id].review,0);
  snapshot=read(service,snapshot,'read');row=db.query('SELECT * FROM reading_state WHERE node_id=?').get(node.id);assert.equal(row.interval_ms,129600000);
  // 固定稍后只改学习日到期，保留阅读增长间隔和次数。
  now=row.due_at;snapshot=service.refresh();snapshot=read(service,snapshot,'later');row=db.query('SELECT * FROM reading_state WHERE node_id=?').get(node.id);
  assert.equal(row.interval_ms,129600000);assert.equal(row.reps,2);
  const nextDay=new Date(now);nextDay.setUTCHours(service.config().settings.dayStartHour,0,0,0);
  if(nextDay.getTime()>now)nextDay.setUTCDate(nextDay.getUTCDate()-1);
  nextDay.setUTCDate(nextDay.getUTCDate()+1);assert.equal(row.due_at,nextDay.getTime());
  now=row.due_at;snapshot=service.refresh();assert.equal(snapshot.item.id,node.id);
  const beforeSoon={...row};snapshot=read(service,snapshot,'soon');assert.equal(snapshot.item.id,node.id);
  row=db.query('SELECT * FROM reading_state WHERE node_id=?').get(node.id);
  assert.equal(row.interval_ms,beforeSoon.interval_ms);assert.equal(row.reps,beforeSoon.reps);assert.equal(row.due_at,beforeSoon.due_at);
  now=row.due_at;snapshot=service.refresh();read(service,snapshot,'dismiss');assert.equal(service.nodeState(node.id).enabled,false);assert.equal(service.nodeState(node.id).dismissed,true);
  const stopped=db.query('SELECT due_at,interval_ms,reps FROM reading_state WHERE node_id=?').get(node.id);
  assert.deepEqual({...stopped},{due_at:row.due_at,interval_ms:row.interval_ms,reps:row.reps});
  const restored=service.undo();assert.equal(restored.item.id,node.id);assert.equal(service.nodeState(node.id).enabled,true);assert.equal(service.nodeState(node.id).dismissed,false);
  assert.equal(db.query('SELECT count(*) n FROM reading_log WHERE undone_at IS NULL').get().n,3);
  service.setPriority(node.id,1);assert.equal(service.nodeState(node.id).effectivePriority,1);
 }finally{db.close();}
});

test('changing the current To-do priority reorders the queue without recording a read',async()=>{
 const db=repo();try{
  const service=await StudyService.create(db,()=>base),deck=folder(db);await service.hierarchyChanged();
  const first=ready(db,service,deck.id,'topic','First'),second=ready(db,service,deck.id,'topic','Second');
  const review=ready(db,service,deck.id,'cloze','Review');
  service.setPriority(first.id,1);service.setPriority(second.id,5);
  service.setPushEnabled(second.id,false);
  const start=service.start(null,'reading');
  assert.equal(start.item.id,first.id);
  service.setPushEnabled(second.id,true);
  const submission={sessionId:start.sessionId,token:start.item.token,revision:start.item.revision,position:3};
  const unchanged=service.setPriority(first.id,1,submission);
  assert.equal(unchanged.item.token,start.item.token);
  const next=service.setPriority(first.id,0,submission);
  assert.equal(next.item.id,second.id);
  assert.equal(next.completed,0);
  assert.equal(next.canUndo,false);
  assert.equal(db.query('SELECT count(*) n FROM reading_log').get().n,0);
  assert.equal(service.nodeState(first.id).readingPosition,3);
  const returned=read(service,next,'soon');
  assert.equal(returned.item.id,first.id);
  assert.equal(returned.item.priority,0);
  const reviewing=service.start();
  assert.equal(reviewing.item.id,review.id);
  service.setPriority(review.id,2);
  assert.equal(service.refresh().item.token,reviewing.item.token);
 }finally{db.close();}
});

test('1.7 auto-postpone protects high priority and reading position persists',async()=>{
 const db=repo();let now=base;try{
  const service=await serviceWithSteps(db,()=>now),f=folder(db);
  const cfg=service.config();await service.saveConfig({settings:{...cfg.settings,readingBacklogLimit:5},shortcuts:cfg.shortcuts});
  const ids=[];for(let i=0;i<8;i++)ids.push(ready(db,service,f.id,'material','材料'+i).id);
  // 前两张优先级 1（受保护），其余优先级 9（低优先级，超出上限应被 auto-postpone）
  for(const id of ids)service.setPriority(id,5);
  service.setPriority(ids[0],1);service.setPriority(ids[1],1);
  for(let i=2;i<8;i++)service.setPriority(ids[i],9);
  const snapshot=service.start(f.id,'reading');
  // 1.32：auto-postpone 已取消——积压允许存在，不再自动延后
  assert.equal(snapshot.postponed,0);

  const rows=db.query(`SELECT node_id,due_at FROM reading_state WHERE node_id IN (${ids.map(()=>'?').join(',')})`).all(...ids);
  const byId=new Map(rows.map((row)=>[String(row.node_id),Number(row.due_at)]));
  for(let i=0;i<2;i++)assert.equal(byId.get(ids[i]),now,'高优先级不被延后');
  // 1.32：取消 auto-postpone 后，低优先级也不会被推开，全部保持原到期时间
  for(const id of ids.slice(2))assert.equal(byId.get(id),now,'低优先级同样不延后');

  for(const id of ids.slice(2))assert.ok(byId.get(id)===now||byId.get(id)===now+86400000);
  // 1.7 ③：阅读点读写
  service.setReadingPosition(ids[0],1234);
  assert.equal(service.nodeState(ids[0]).readingPosition,1234);
 }finally{db.close();}
});

test('global review accepts cleared content but omits suspended cards, spans folders and keeps moved branches eligible',async()=>{
 const db=repo();try{
  const service=await serviceWithSteps(db,()=>base),a=folder(db,'A'),b=folder(db,'B');
  const topic=ready(db,service,a.id,'topic'),child=ready(db,service,topic.id),other=ready(db,service,b.id);
  const empty=db.create({parentId:a.id,kind:'cloze'}).node;service.register(empty.id);
  await service.hierarchyChanged();assert.equal(service.counts()[a.id].new,1);assert.equal(service.counts()[b.id].new,1);
  service.setEnabled(child.id,false);assert.equal(service.counts()[a.id].new,0);assert.equal(service.start(a.id,'cards').item.id,other.id);
  service.setEnabled(child.id,true);let snapshot=service.start(a.id,'cards');assert.ok([child.id,other.id].includes(snapshot.item.id));const current=snapshot.item.id;
  db.move(topic.id,b.id);await service.hierarchyChanged();assert.equal(db.getNode(child.id).folderId,b.id);assert.equal(service.refresh().item.id,current);
  assert.equal(service.counts()[a.id].new,0);assert.equal(service.counts()[b.id].new,2);
  snapshot=service.start(b.id,'cards');assert.ok([child.id,other.id].includes(snapshot.item.id));
  const picked=db.getNode(snapshot.item.id);db.save({id:picked.id,revision:picked.revision,content:'',answer:''});service.invalidate();
  grade(service,snapshot,3);assert.equal(db.query('SELECT COUNT(*) n FROM review_log WHERE node_id=?').get(picked.id).n,1);assert.notEqual(service.refresh().item?.id,picked.id);
  const countsBefore={...service.counts()[b.id]};
  db.remove(b.id);await service.hierarchyChanged();
  // 1.121：删文件夹＝整棵子树一起进垃圾桶（不再把分支上移到上级）
  assert.equal(db.getNode(b.id),null);assert.equal(db.getNode(topic.id),null);assert.equal(db.getNode(child.id),null);
  assert.equal(db.query('PRAGMA foreign_key_check').all().length,0);
  // 恢复：整棵分支回来，父子关系与可复习卡片数量都与删除前一致
  db.trashRestore(b.id);await service.hierarchyChanged();
  assert.equal(db.getNode(topic.id).folderId,b.id);assert.equal(db.getNode(child.id).folderId,b.id);
  assert.deepEqual({...service.counts()[b.id]},countsBefore);
 }finally{db.close();}
});

test('schema-2 migration preserves content and previous FSRS state and assigns all branches to folders',async()=>{
 const db=repo();try{
  const service=await serviceWithSteps(db,()=>base),f=folder(db),root=ready(db,service,f.id,'topic'),card=ready(db,service,root.id);
  grade(service,service.start(f.id,'cards'),3);
  const before=db.query('SELECT state FROM review_cards WHERE node_id=?').get(card.id).state;
  const rows=db.query("SELECT id,content,answer FROM nodes WHERE kind!='folder'").all();
  db.db.exec(`DROP TRIGGER node_requires_folder_insert;DROP TRIGGER node_requires_folder_update;
   DROP TRIGGER IF EXISTS node_kind_totals_insert;DROP TRIGGER IF EXISTS node_kind_totals_update;DROP TRIGGER IF EXISTS node_kind_totals_delete;DROP TABLE IF EXISTS node_kind_totals;
   DROP TRIGGER IF EXISTS review_due_day_totals_insert;DROP TRIGGER IF EXISTS review_due_day_totals_delete;DROP TRIGGER IF EXISTS review_due_day_totals_update;DROP TABLE IF EXISTS review_due_day_totals;
   DROP TRIGGER IF EXISTS reading_due_day_totals_insert;DROP TRIGGER IF EXISTS reading_due_day_totals_delete;DROP TRIGGER IF EXISTS reading_due_day_totals_update;DROP TABLE IF EXISTS reading_due_day_totals;
   DROP TRIGGER IF EXISTS node_kind_totals_insert;DROP TRIGGER IF EXISTS node_kind_totals_update;DROP TRIGGER IF EXISTS node_kind_totals_delete;DROP TABLE IF EXISTS node_kind_totals;
   DROP TRIGGER IF EXISTS review_due_day_totals_insert;DROP TRIGGER IF EXISTS review_due_day_totals_delete;DROP TRIGGER IF EXISTS review_due_day_totals_update;DROP TABLE IF EXISTS review_due_day_totals;
   DROP TRIGGER IF EXISTS reading_due_day_totals_insert;DROP TRIGGER IF EXISTS reading_due_day_totals_delete;DROP TRIGGER IF EXISTS reading_due_day_totals_update;DROP TABLE IF EXISTS reading_due_day_totals;
   DROP INDEX nodes_folder;DROP INDEX nodes_push_ready;DROP INDEX IF EXISTS idx_nodes_tree_light;DROP INDEX IF EXISTS idx_nodes_study_counts;DROP INDEX IF EXISTS idx_review_cards_queue;DROP INDEX IF EXISTS idx_reading_state_counts;DROP INDEX IF EXISTS idx_review_cards_due_cover;DROP INDEX IF EXISTS idx_review_cards_stage_stream;DROP INDEX IF EXISTS idx_reading_state_due_cover;DROP INDEX IF EXISTS idx_nodes_abs_priority;DROP TRIGGER IF EXISTS nodes_study_denorm_update;DROP TRIGGER IF EXISTS review_cards_denorm_insert;DROP TRIGGER IF EXISTS review_cards_denorm_enabled;DROP TRIGGER IF EXISTS review_cards_denorm_deck;DROP TRIGGER IF EXISTS review_cards_denorm_delete;DROP TRIGGER IF EXISTS reading_state_denorm_insert;DROP INDEX review_stage_due;DROP TABLE reading_state;DROP TABLE reading_log;DROP TABLE study_operations;
   DROP TRIGGER sync_content_insert;DROP TRIGGER sync_content_update;DROP TRIGGER sync_content_delete;DROP TRIGGER sync_content_attachment_update;
   DROP TRIGGER sync_content_before_delete;DROP TRIGGER sync_content_after_restore;DROP TRIGGER sync_content_after_purge;
   DROP TABLE sync_content_local;DROP TABLE sync_content_dirty;DROP TABLE sync_content_pending;DROP TABLE sync_content_deleted_schedule;DROP TABLE sync_content_versions;
   ALTER TABLE nodes DROP COLUMN folder_id;ALTER TABLE nodes DROP COLUMN priority;ALTER TABLE nodes DROP COLUMN study_ready;
   DROP TABLE card_dependency_overrides;DROP TABLE card_relations;ALTER TABLE review_cards DROP COLUMN stage;PRAGMA user_version=2;`);
  db.query('UPDATE nodes SET parent_id=NULL WHERE id=?').run(root.id);db.setSetting('studySeededV3',false);
  const path=db.dataDir;db.close();const migrated=new Repository(path);
  try{
   assert.equal(migrated.info().schemaVersion,47);assert.equal(migrated.getNode(root.id).folderId,'folder:unfiled');
   assert.equal(migrated.getNode(card.id).folderId,'folder:unfiled');
   assert.deepEqual(migrated.query("SELECT id,content,answer FROM nodes WHERE kind!='folder'").all(),rows);
   assert.equal(migrated.query('SELECT state FROM review_cards WHERE node_id=?').get(card.id).state,before);
   assert.equal(migrated.query('SELECT stage FROM review_cards WHERE node_id=?').get(card.id).stage,1);
   assert.equal(migrated.query('PRAGMA integrity_check').get().integrity_check,'ok');
   assert.equal(migrated.query('PRAGMA foreign_key_check').all().length,0);
   const migratedService=await StudyService.create(migrated,()=>base);assert.equal(migratedService.counts()['folder:unfiled'].learning,0);
  }finally{migrated.close();}
 }finally{try{db.close();}catch{}}
});

// R02：评价先修子卡后搁置直接先修父卡至下一学习日（仅手动先修、保原到期、不反向），撤销解除搁置不改原到期。
test('burying direct prerequisite parent keeps due date and undo removes burial only',async()=>{
 const db=repo();let now=base;
 try{
  const service=await StudyService.create(db,()=>now),deck=folder(db);
  const parentCard=ready(db,service,deck.id,'cloze','父卡');
  const relations=new CardRelations(db);
  const makeChild=title=>{
   const node=relations.createChild(parentCard.id,title).node;
   db.save({id:node.id,revision:0,content:'子问题',answer:'子答案'});
   service.register(node.id);service.setEnabled(node.id,true);service.invalidate();
   return db.getNode(node.id);
  };
  const children=['子甲','子乙'].map(makeChild);
  const config=service.config();
  await service.saveConfig({settings:{...config.settings,enableShortTerm:false,buryNew:true,buryReview:true,buryLearning:true,prerequisiteReviewDays:1,loadBalance:false,reviewFuzz:false},shortcuts:config.shortcuts});
  for(const child of children)service.setPrerequisite({id:parentCard.id,prerequisiteId:child.id,mode:'require'});
  for(const card of [parentCard,...children])service.setEnabled(card.id,true);
  const dueOf=id=>Number(db.query('SELECT due_at FROM review_cards WHERE node_id=?').get(id).due_at);
  const buriedOf=id=>Boolean(db.query("SELECT 1 FROM node_tags WHERE node_id=? AND tag='buried'").get(id));
  const tomorrow=new Date(now);tomorrow.setUTCHours(4,0,0,0);if(tomorrow.getTime()<=now)tomorrow.setUTCDate(tomorrow.getUTCDate()+1);
  const childDue=now+1;
  db.query('UPDATE review_cards SET due_at=? WHERE node_id IN (?,?)').run(childDue,...children.map(card=>card.id));
  // 两张子卡先各自达标（首次达标会按开关把当日待出的父卡搁置，随后解除）
  for(const child of children){
   db.query('UPDATE review_cards SET due_at=? WHERE node_id=?').run(now,child.id);
   service.invalidate();
   service.start();
   grade(service,service.focus(child.id),4);
  }
  assert.ok(service.prerequisites(parentCard.id).blocked===false,'子卡全部达标后父卡解锁');
  service.unbury(parentCard.id);
  const parentBefore=dueOf(parentCard.id);
  const childDueBefore=children.map(card=>dueOf(card.id));
  // 反向不搁置：评价父卡不会搁置它的先修子卡
  service.invalidate();
  service.start();
  const opened=service.focus(parentCard.id);
  assert.equal(opened.item.id,parentCard.id);
  grade(service,opened,3);
  children.forEach((child,i)=>{
   assert.equal(buriedOf(child.id),false,child.title+' 不应因父卡复习被搁置');
   assert.equal(dueOf(child.id),childDueBefore[i]);
  });
  // 让父卡重新成为当日待出的新卡，再评价已达标子卡
  db.query("UPDATE review_cards SET stage=0,due_at=? WHERE node_id=?").run(now+1,parentCard.id);
  db.query("UPDATE review_cards SET stage=2,due_at=? WHERE node_id=?").run(now-1000,children[0].id);
  service.invalidate();
  const parentBeforeBury=dueOf(parentCard.id);
  service.start();
  const snap=service.focus(children[0].id);
  grade(service,snap,3);
  assert.equal(dueOf(parentCard.id),parentBeforeBury,'搁置直接先修父卡必须保留原到期日');
  assert.equal(buriedOf(parentCard.id),true,'达标子卡评价后应搁置直接先修父卡');
  assert.equal(Number(db.query('SELECT buried_until FROM review_cards WHERE node_id=?').get(parentCard.id).buried_until),tomorrow.getTime());
  assert.equal(buriedOf(children[1].id),false,'兄弟子卡不受影响');
  service.undo();
  assert.equal(dueOf(parentCard.id),parentBeforeBury,'撤销搁置评价必须保留父卡原到期日');
  assert.equal(buriedOf(parentCard.id),false,'撤销后移除搁置标签');
  assert.equal(Number(db.query('SELECT buried_until FROM review_cards WHERE node_id=?').get(parentCard.id).buried_until),0);
 }finally{db.close();}
});

test('重来后先出其它卡，提前量内才回头补学习卡',async()=>{
 const db=repo(),now=base;
 try{
  const study=await StudyService.create(db,()=>now),deck=folder(db);await study.hierarchyChanged();
  const c=study.config();
  await study.saveConfig({settings:{...c.settings,enableShortTerm:true,learnAheadMinutes:20},shortcuts:c.shortcuts});
  const first=ready(db,study,deck.id,'cloze','提前一'),second=ready(db,study,deck.id,'cloze','提前二');
  const open=study.startDeck(deck.id,'cards');
  assert.equal(open.item.id,first.id);
  // 评「重来」后不能立刻重复这张，要先出主队列里的另一张
  const afterAgain=grade(study,open,1);
  assert.equal(afterAgain.item.id,second.id,'重来后应先出其它卡');
  // 主队列空了，提前量内的学习卡才回头补上
  const last=grade(study,afterAgain,3);
  assert.equal(last.item.id,first.id,'主队列空了才补学习卡');
 }finally{db.close();}
});

// 同一天到期的复习卡连续评「良好」，看新到期日落在未来哪几天（0 = 今天）。
async function loadBalanceHistogram(loadBalance,stability=20,count=20){
 const db=repo(),now=base;
 try{
  const study=await StudyService.create(db,()=>now),deck=folder(db);
  const config=study.config();
  await study.saveConfig({settings:{...config.settings,loadBalance},shortcuts:config.shortcuts});
  for(let index=0;index<count;index++){
   const card=ready(db,study,deck.id,'cloze','摊平'+index);
   const row=db.query('SELECT state FROM review_cards WHERE node_id=?').get(card.id);
   const state={...JSON.parse(row.state),state:2,stability,stabilityFast:stability,difficulty:5,reps:1,
     lastReviewAt:new Date(now-stability*86400000),dueAt:new Date(now)};
   db.query('UPDATE review_cards SET stage=2,due_at=?,state=? WHERE node_id=?').run(now,JSON.stringify(state),card.id);
  }
  study.invalidate();
  let snapshot=study.start(deck.id,'cards');
  while(snapshot.item)snapshot=grade(study,snapshot,3);
  const date=new Date(now);date.setUTCHours(4,0,0,0);if(date.getTime()>now)date.setUTCDate(date.getUTCDate()-1);
  const dayStart=date.getTime();
  const histogram=new Map();
  for(const row of db.query("SELECT node_id FROM review_cards WHERE stage=2 AND enabled=1").all()){
   const due=Number(db.query('SELECT due_at FROM review_cards WHERE node_id=?').get(row.node_id).due_at);
   const day=Math.floor((due-dayStart)/86400000);
   histogram.set(day,(histogram.get(day)||0)+1);
  }
  return {histogram,completed:snapshot.completed};
 }finally{db.close();}
}

test('负载均衡把同一天到期的复习卡摊到 fuzz 窗口内的多天，关闭时仍全落在同一天',async()=>{
 const off=await loadBalanceHistogram(false),on=await loadBalanceHistogram(true);
 assert.equal(off.completed,20);assert.equal(on.completed,20,'今天的出卡数量不变');
 assert.equal(off.histogram.size,1);
 const offDay=[...off.histogram.keys()][0];
 assert.equal([...off.histogram.values()][0],20,'关闭时全部落在同一天');
 assert.equal([...on.histogram.values()].reduce((sum,value)=>sum+value,0),20);
 assert.ok(on.histogram.size>=2,'开启后应至少落在两天：'+JSON.stringify([...on.histogram]));
 assert.ok(Math.max(...on.histogram.values())<=12,'开启后最忙的一天不该再挤 20 张：'+JSON.stringify([...on.histogram]));
 // Anki 的窗口是双向的，而且权重偏向窗口里更早的日子
 assert.ok([...on.histogram.keys()].some(day=>day<offDay),'应有卡排到理想日之前：'+JSON.stringify([...on.histogram]));
 assert.ok([...on.histogram.keys()].some(day=>day>offDay),'应有卡排到理想日之后：'+JSON.stringify([...on.histogram]));
});

test('负载均衡不改今天的队列：当天到期的复习卡数量不变',async()=>{
 const db=repo(),now=base;
 try{
  const study=await StudyService.create(db,()=>now),deck=folder(db);
  for(let index=0;index<5;index++){
   const card=ready(db,study,deck.id,'cloze','今天'+index);
   const row=db.query('SELECT state FROM review_cards WHERE node_id=?').get(card.id);
   const state={...JSON.parse(row.state),state:2,stability:20,stabilityFast:20,difficulty:5,reps:1,lastReviewAt:new Date(now-20*86400000),dueAt:new Date(now)};
   db.query('UPDATE review_cards SET stage=2,due_at=?,state=? WHERE node_id=?').run(now,JSON.stringify(state),card.id);
  }
  study.invalidate();
  assert.equal(study.counts()[deck.id].review,5);
  const first=study.start(deck.id,'cards');
  assert.equal(study.counts()[deck.id].review,5,'负载均衡不改今天的到期数量');
  assert.equal(db.query("SELECT count(*) n FROM review_cards WHERE stage=2 AND enabled=1 AND due_at<=?").get(now).n,5);
  // 评掉一张后它挪到未来，今天只剩 4 张
  const next=grade(study,first,3);
  assert.equal(next.completed,1);
  assert.equal(study.counts()[deck.id].review,4);
 }finally{db.close();}
});

test('负载均衡包含间隔超过 90 天的卡片，保持算法间隔不变并落在 fuzz 安全窗口内',async()=>{
 const run=async settings=>{
  const db=repo(),now=base;
  try{
   const study=await StudyService.create(db,()=>now),deck=folder(db);
   const config=study.config();
   await study.saveConfig({settings:{...config.settings,...settings},shortcuts:config.shortcuts});
   const card=ready(db,study,deck.id,'cloze','长间隔');
   const row=db.query('SELECT state FROM review_cards WHERE node_id=?').get(card.id);
   const state={...JSON.parse(row.state),state:2,stability:500,stabilityFast:500,difficulty:5,reps:1,
     lastReviewAt:new Date(now-500*86400000),dueAt:new Date(now)};
   db.query('UPDATE review_cards SET stage=2,due_at=?,state=? WHERE node_id=?').run(now,JSON.stringify(state),card.id);
   study.invalidate();
   const graded=grade(study,study.start(deck.id,'cards'),3);
   assert.equal(graded.completed,1);
   const stored=db.query('SELECT due_at,state FROM review_cards WHERE node_id=?').get(card.id);
   return {dueAt:Number(stored.due_at),state:JSON.parse(stored.state)};
  }finally{db.close();}
 };
 const off=await run({loadBalance:false,reviewFuzz:false}),on=await run({loadBalance:true,reviewFuzz:false});
 assert.ok((off.dueAt-base)/86400000>90,'这条用例要覆盖间隔 >90 天：'+((off.dueAt-base)/86400000).toFixed(1));
 // 目标行为：启用负载均衡时取消固定 90 天限制，>90 天卡片同样在 fuzz 安全窗口内参与选日，算法间隔与底层状态不变。
 const [lower,upper]=constrainedFuzzBounds(off.state.scheduledDays,1,DEFAULT_SETTINGS.maximumInterval);
 const onDays=studyDayInterval(base,on.dueAt,DEFAULT_SETTINGS.dayStartHour);
 assert.ok(onDays>=lower&&onDays<=upper,'长间隔落定日应在 fuzz 安全窗口内：'+JSON.stringify({onDays,lower,upper}));
 assert.equal(on.state.scheduledDays,off.state.scheduledDays,'算法间隔不因负载均衡改变');
 assert.equal(on.state.stability,off.state.stability,'底层记忆状态不变');
 // 状态 JSON 里的 dueAt 要和库里一致，同步重放才不会拿到旧日期
 assert.equal(new Date(on.state.dueAt).getTime(),on.dueAt);
 assert.equal(on.state.finalIntervalDays,onDays);
});

test('复习间隔 fuzz：落在 Anki 的 fuzz 区间内，且同一张卡的输入结果稳定',async()=>{
 const run=async reviewFuzz=>{
  const db=repo(),now=base;
  try{
   const study=await StudyService.create(db,()=>now),deck=folder(db);
   const config=study.config();
   await study.saveConfig({settings:{...config.settings,loadBalance:false,reviewFuzz},shortcuts:config.shortcuts});
   const cards=[];
   for(let index=0;index<6;index++){
    const card=ready(db,study,deck.id,'cloze','抖动'+index);
    const row=db.query('SELECT state FROM review_cards WHERE node_id=?').get(card.id);
    const state={...JSON.parse(row.state),state:2,stability:20,stabilityFast:20,difficulty:5,reps:1,
      scheduledDays:20,lastReviewAt:new Date(now-20*86400000),dueAt:new Date(now)};
    db.query('UPDATE review_cards SET stage=2,due_at=?,state=? WHERE node_id=?').run(now,JSON.stringify(state),card.id);
    cards.push(card.id);
   }
   study.invalidate();
   let snapshot=study.start(deck.id,'cards');
   while(snapshot.item)snapshot=grade(study,snapshot,3);
   return cards.map(id=>{
    const stored=db.query('SELECT due_at,state FROM review_cards WHERE node_id=?').get(id);
    const parsed=JSON.parse(stored.state);
    // 到期日按天对齐到 4 点，改用「距上次复习的天数」反推间隔
    const last=now-20*86400000;
    const alignDay=ms=>{const d=new Date(ms);d.setUTCHours(4,0,0,0);if(d.getTime()>ms)d.setUTCDate(d.getUTCDate()-1);return d.getTime();};
    return {days:Math.round((Number(stored.due_at)-last)/86400000)-20,raw:Number(parsed.scheduledDays),
      due:Number(stored.due_at),aligned:alignDay(now+Math.round(Number(parsed.scheduledDays))*86400000)};
   });
  }finally{db.close();}
 };
 const fuzzed=await run(true),plain=await run(false);
 const delta=(interval)=>(interval<2.5?0:1+0.15*Math.max(0,Math.min(interval,7)-2.5)
   +0.10*Math.max(0,Math.min(interval,20)-7)+0.05*Math.max(0,interval-20));
 for(const row of fuzzed){
  assert.ok(Math.abs(row.days-row.raw)<=Math.ceil(delta(row.raw))+1,'fuzz 结果要落在 Anki 的 fuzz 区间内：'+JSON.stringify(row));
 }
 for(const row of plain)assert.equal(row.due,row.aligned,'关闭 fuzz 时就是四舍五入后的间隔（并按天对齐）');
 // 六张卡里至少有一个被 fuzz 挪动过（同一批卡不会全部落在理想日）
 assert.ok(fuzzed.some((row,index)=>row.due!==plain[index].aligned),'fuzz 应该真的挪动间隔：'+JSON.stringify(fuzzed));
});

test('负载均衡与复习抖动默认开启，取值校验',()=>{
 const settings=normalizeSettings({});
 assert.equal(settings.loadBalance,true);
 assert.throws(()=>normalizeSettings({...DEFAULT_SETTINGS,loadBalance:'yes'}),/负载均衡设置无效/);
 assert.throws(()=>normalizeSettings({...DEFAULT_SETTINGS,reviewFuzz:1}),/复习间隔抖动设置无效/);
});

test('学习步序号写进 learning_step 列，毕业后归零、撤销时还原',async()=>{
 const db=repo();let now=base;
 try{
  const study=await serviceWithSteps(db,()=>now),deck=folder(db);
  await study.hierarchyChanged();
  const card=ready(db,study,deck.id,'cloze','学习步');
  const step=()=>Number(db.query('SELECT learning_step FROM review_cards WHERE node_id=?').get(card.id).learning_step);
  assert.equal(step(),0);
  grade(study,study.startDeck(deck.id,'cards'),3);
  assert.equal(step(),1,'评完第一步后 learning_step=1');
  now+=11*60000;
  const second=study.refresh();
  assert.equal(second.item.id,card.id);
  grade(study,second,3);
  assert.equal(Number(db.query('SELECT stage FROM review_cards WHERE node_id=?').get(card.id).stage),2,'毕业成复习卡');
  assert.equal(step(),0,'毕业后回到第 0 步');
  study.undo();
  assert.equal(step(),1,'撤销评分后 learning_step 一起还原');
 }finally{db.close();}
});

test('统计：今日复习与今日学习分开数，到期预测只算复习卡',async()=>{
 const db=repo();const now=base;
 try{
  const study=await StudyService.create(db,()=>now),deck=folder(db);
  const review=ready(db,study,deck.id,'cloze','复习卡'),fresh=ready(db,study,deck.id,'cloze','新卡');
  const row=db.query('SELECT state FROM review_cards WHERE node_id=?').get(review.id);
  const state={...JSON.parse(row.state),state:2,stability:10,stabilityFast:10,difficulty:5,reps:1,lastReviewAt:new Date(now-10*86400000),dueAt:new Date(now)};
  db.query('UPDATE review_cards SET stage=2,due_at=?,state=? WHERE node_id=?').run(now,JSON.stringify(state),review.id);
  study.invalidate();
  let snapshot=study.start(deck.id,'cards');
  let graded=0;
  while(snapshot.item){graded++;snapshot=grade(study,snapshot,3);}
  assert.equal(graded,2,'两张都评过一次');
  assert.equal(Number(db.query('SELECT stage FROM review_cards WHERE node_id=?').get(fresh.id).stage),1,'新卡评一次还在学习');
  const stats=study.statistics({days:7});
  assert.equal(stats.today.review,1,'今天只有一张复习卡');
  assert.equal(stats.today.learning,1,'新卡的学习不计入复习量');
  const forecastTotal=(stats.forecast||[]).reduce((sum,entry)=>sum+Number(entry.count),0);
  assert.equal(forecastTotal,1,'到期预测只算复习卡（学习中的卡不算）');
 }finally{db.close();}
});

test('grade -> undo -> grade again starts from the restored schedule and keeps one live log',async()=>{
 const db=repo();const now=base;
 try{
  const service=await StudyService.create(db,()=>now),deck=folder(db);await service.hierarchyChanged();
  const node=ready(db,service,deck.id);
  const baseline=db.query('SELECT * FROM review_cards WHERE node_id=?').get(node.id);
  const first=service.start(deck.id,'cards');
  grade(service,first,3);
  const once=db.query('SELECT * FROM review_cards WHERE node_id=?').get(node.id);
  assert.notEqual(once.state,baseline.state,'first grade writes a new state');
  const restored=service.undo();
  const undone=db.query('SELECT * FROM review_cards WHERE node_id=?').get(node.id);
  assert.equal(undone.state,baseline.state,'undo restores the state json');
  assert.equal(undone.due_at,baseline.due_at,'undo restores the due date');
  assert.equal(undone.stage,baseline.stage,'undo restores the stage');
  assert.ok(undone.revision>baseline.revision,'undo bumps revision');
  assert.equal(undone.enabled,1,'undo keeps the card enabled');
  assert.equal(restored.item.id,node.id,'undo puts the same card back on screen');
  assert.ok(restored.item.token!==first.item.token,'re-grading uses a fresh token');
  const again=grade(service,restored,4);
  assert.equal(again.completed,1,'second grade counts once');
  const logs=db.query('SELECT rating,before_state,undone_at FROM review_log WHERE node_id=? ORDER BY reviewed_at,rowid').all(node.id);
  assert.equal(logs.length,2,'exactly two log rows: the undone one and the live one');
  assert.equal(logs.filter(row=>row.undone_at===null).length,1,'exactly one live log');
  assert.equal(logs[0].before_state,baseline.state,'second grade starts from the restored schedule');
  assert.equal(Number(logs[1].rating),4,'second grade keeps its own rating');
 }finally{db.close();}
});

test('清空记忆记录：评价记录全删、重置成新卡并直接进复习，不进待办',async()=>{
 const db=repo();let now=base;
 try{
  const service=await StudyService.create(db,()=>now),deck=folder(db);
  const target=ready(db,service,deck.id);
  grade(service,service.start(),1);
  service.stop();
  db.query("INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?,'leech')").run(target.id);
  db.query("INSERT INTO reading_log(event_id,node_id,reviewed_at,action,before_state,after_state,undone_at) VALUES(?,?,?,?,?,?,NULL)")
    .run('log-'+target.id,target.id,now,'read','{}','{}');
  const operationsBefore=db.query('SELECT event_id FROM study_operations WHERE node_id=?').all(target.id).map(row=>row.event_id);
  assert.ok(operationsBefore.length>0,'先有一条可撤销的评价');
  assert.ok(db.query('SELECT count(*) n FROM review_log WHERE node_id=?').get(target.id).n>0);

  service.clearMemoryHistory(target.id);

  assert.equal(db.query('SELECT count(*) n FROM review_log WHERE node_id=?').get(target.id).n,0,'评价记录清空');
  assert.equal(db.query('SELECT count(*) n FROM reading_log WHERE node_id=?').get(target.id).n,0,'待办记录清空');
  for(const id of operationsBefore)
    assert.equal(db.query('SELECT 1 FROM study_operations WHERE event_id=?').get(id),undefined,'旧撤销记录清空');
  assert.equal(db.query("SELECT 1 FROM node_tags WHERE node_id=? AND tag='leech'").get(target.id),undefined,'leech 标签清掉');
  const card=db.query('SELECT enabled,stage FROM review_cards WHERE node_id=?').get(target.id);
  assert.equal(card.enabled,1,'直接进复习队列');
  assert.equal(card.stage,0,'从新卡开始');
  assert.equal(db.query('SELECT enabled FROM reading_state WHERE node_id=?').get(target.id).enabled,0,'不进待办推送');
  assert.equal(service.start().item.id,target.id,'下一张就是它');
 }finally{db.close();}
});

test('暂停后加入复习只是取消暂停：记忆状态保留',async()=>{
 const db=repo();let now=base;
 try{
  const service=await StudyService.create(db,()=>now),deck=folder(db);
  const target=ready(db,service,deck.id);
  service.setEnabled(target.id,true);
  const learned={...JSON.parse(db.query('SELECT state FROM review_cards WHERE node_id=?').get(target.id).state),
    stability:12.5,difficulty:6,reps:3,lapses:1,lastReviewAt:now};
  const due=now+86400000;
  db.query('UPDATE review_cards SET state=?,due_at=? WHERE node_id=?').run(JSON.stringify(learned),due,target.id);

  service.setEnabled(target.id,false);
  service.setEnabled(target.id,true);

  const row=db.query('SELECT state,due_at,enabled FROM review_cards WHERE node_id=?').get(target.id);
  const state=JSON.parse(row.state);
  assert.equal(row.enabled,1);
  assert.equal(state.stability,12.5,'稳定性保留');
  assert.equal(state.reps,3,'复习次数保留');
  assert.equal(state.lapses,1,'遗忘次数保留');
  assert.equal(row.due_at,due,'到期时间不变');
 }finally{db.close();}
});

test('从没记忆过的检测卡加入复习＝直接按 FSRS 新卡开始',async()=>{
 const db=repo();let now=base;
 try{
  const service=await StudyService.create(db,()=>now),deck=folder(db);
  const target=ready(db,service,deck.id);
  service.setEnabled(target.id,true);
  const row=db.query('SELECT state,due_at FROM review_cards WHERE node_id=?').get(target.id);
  const state=JSON.parse(row.state);
  assert.equal(state.stability,0);
  assert.equal(state.reps,0);
  assert.equal(row.due_at,now,'到期时间取当前时间');
 }finally{db.close();}
});


test('due order follows due dates, and interday learners use review grouping and quota',async()=>{
 const db=repo(),now=base;
 try{
  const study=await StudyService.create(db,()=>now),deck=folder(db);
  const reviewDeck=db.zones.createContainer('review','Review scope');
  await study.hierarchyChanged();
  const ids=[ready(db,study,deck.id).id,ready(db,study,deck.id).id];
  db.zones.moveCards('review',ids,reviewDeck);
  const cfg=study.config();
  await study.saveConfig({settings:{...cfg.settings,reviewOrder:'due',loadBalance:false},shortcuts:cfg.shortcuts});
  const set=(id,stage,due,interday=0)=>{
   const state=JSON.parse(db.query('SELECT state FROM review_cards WHERE node_id=?').get(id).state);
   Object.assign(state,{state:stage,stability:10,stabilityFast:10,difficulty:5,reps:2,lastReviewAt:new Date(now-10*86400000),dueAt:new Date(due)});
   db.query('UPDATE review_cards SET state=?,stage=?,due_at=?,day_learning=? WHERE node_id=?').run(JSON.stringify(state),stage,due,interday,id);
  };
  for(const older of [0,1]){
   ids.forEach((id,i)=>set(id,2,now-(i===older?3:1)*86400000));
   study.invalidate();
   assert.equal(study.startDeck(reviewDeck,'cards').item.id,ids[older]);
   study.stop();
  }
  await study.saveConfig({settings:{...study.config().settings,interdayLearningMix:'after'},shortcuts:cfg.shortcuts});
  set(ids[0],1,now-86400000,1);set(ids[1],2,now-2*86400000);
  study.invalidate();
  assert.equal(study.startDeck(reviewDeck,'cards').item.id,ids[1]);
  study.stop();
  await study.saveDeckConfig({folderId:reviewDeck,overrides:{reviewPerDay:0}});
  assert.equal(study.startDeck(reviewDeck,'cards').item,null);
 }finally{db.close();}
});

test('rescheduling keeps due representations aligned and repeated application makes no changes',async()=>{
 const db=repo(),now=base;
 try{
  const study=await StudyService.create(db,()=>now),deck=folder(db);
  await study.hierarchyChanged();
  const id=ready(db,study,deck.id).id;
  const row=db.query('SELECT state FROM review_cards WHERE node_id=?').get(id);
  const state={...JSON.parse(row.state),state:2,stability:10,stabilityFast:10,difficulty:5,reps:2,lastReviewAt:new Date(now-86400000),dueAt:new Date(now)};
  db.query('UPDATE review_cards SET state=?,stage=2,due_at=? WHERE node_id=?').run(JSON.stringify(state),now,id);
  require('./seed-review-history.cjs')(db,id,state);
  assert.equal(study.rescheduleCards('review-deck:default'),1);
  const after=db.query('SELECT state,due_at,revision FROM review_cards WHERE node_id=?').get(id);
  assert.equal(new Date(JSON.parse(after.state).dueAt).getTime(),Number(after.due_at));
  assert.equal(study.rescheduleCards('review-deck:default'),0);
  assert.equal(db.query('SELECT revision FROM review_cards WHERE node_id=?').get(id).revision,after.revision);
 }finally{db.close();}
});


test('final previews match all four submitted ratings with learning fuzz, deck limits and load balancing',async()=>{
 for(const stage of [0,1,2])for(const rating of [1,2,3,4]){
  const db=repo(),now=base;
  try{
   const study=await StudyService.create(db,()=>now),deck=folder(db);
   await study.hierarchyChanged();
   const cfg=study.config();
   await study.saveConfig({settings:{...cfg.settings,enableShortTerm:true,learningSteps:['1m','10m','2d'],learningStepFuzz:true,reviewFuzz:true,loadBalance:true,rescheduleOnChange:false},shortcuts:cfg.shortcuts});
   const reviewDeck=db.zones.createContainer('review','Preview deck');
   await study.hierarchyChanged();
   await study.saveDeckConfig({folderId:reviewDeck,overrides:{maximumInterval:7}});
   const id=ready(db,study,deck.id).id;
   db.zones.moveCards('review',[id],reviewDeck);
   if(stage){
    const state=JSON.parse(db.query('SELECT state FROM review_cards WHERE node_id=?').get(id).state);
    Object.assign(state,{state:stage,stability:100,stabilityFast:100,difficulty:5,reps:3,learningStep:stage===1?1:0,lastReviewAt:new Date(now-86400000),dueAt:new Date(now)});
    db.query('UPDATE review_cards SET state=?,stage=?,learning_step=?,due_at=? WHERE node_id=?').run(JSON.stringify(state),stage,stage===1?1:0,now,id);
   }
   study.invalidate();
   const snapshot=study.startDeck(reviewDeck,'cards'),preview=snapshot.item.preview.find(p=>p.rating===rating);
   grade(study,snapshot,rating);
   const stored=db.query('SELECT due_at,state,stage FROM review_cards WHERE node_id=?').get(id);
   assert.equal(Number(stored.due_at),preview.dueAt,'stage '+stage+' rating '+rating);
   assert.equal(new Date(JSON.parse(stored.state).dueAt).getTime(),preview.dueAt);
   if(stored.stage===2)assert.ok(preview.dueAt-now<=7*86400000);
  }finally{db.close();}
 }
});

test('failed grading rolls back persistence and leaves the same token usable',async()=>{
 const db=repo(),now=base;
 try{
  const study=await StudyService.create(db,()=>now),deck=folder(db);
  await study.hierarchyChanged();
  const id=ready(db,study,deck.id).id,snapshot=study.startDeck(deck.id,'cards');
  const before=db.query('SELECT * FROM review_cards WHERE node_id=?').get(id);
  db.db.exec("CREATE TRIGGER hist.reject_review BEFORE INSERT ON review_log BEGIN SELECT RAISE(ABORT,'test failure'); END");
  assert.throws(()=>grade(study,snapshot,3),/test failure/);
  assert.deepEqual(db.query('SELECT * FROM review_cards WHERE node_id=?').get(id),before);
  db.db.exec('DROP TRIGGER hist.reject_review');
  grade(study,snapshot,3);
  assert.equal(Number(db.query('SELECT count(*) AS n FROM review_log WHERE node_id=?').get(id).n),1);
 }finally{db.close();}
});


test('待办统计、下次出卡和父级额度共享出卡资格',async()=>{
 const db=repo();let now=base;
 try{
  const parent=folder(db);
  const deck=db.create({kind:'folder',parentId:parent.id,title:'子牌组'}).node;
  const service=await StudyService.create(db,()=>now);
  const topic=ready(db,service,deck.id,'topic','主题');
  const paused=ready(db,service,deck.id,'cloze','待办检测卡');
  const buried=ready(db,service,deck.id,'material','暂时搁置');
  const prerequisite=ready(db,service,deck.id,'cloze','复习中');
  const locked=ready(db,service,deck.id,'cloze','先修未完成');
  const blank=ready(db,service,deck.id,'topic','空白','');
  service.setEnabled(paused.id,false);
  service.setEnabled(locked.id,false);
  assert.equal(service.setPrerequisite({id:locked.id,prerequisiteId:prerequisite.id,mode:'require',expected:null}).blocked,true);
  const release=now+86400000;
  db.query('UPDATE reading_state SET buried_until=? WHERE node_id=?').run(release,buried.id);
  service.invalidate();
  await service.saveDeckConfig({folderId:parent.id,overrides:{readingPerDay:1}});
  const summary=()=>service.readingStatistics({folderId:deck.id}).summary;
  const before=summary();
  assert.equal(before.total,3);
  assert.equal(before.eligible,5);
  assert.equal(before.dueToday,4);
  assert.equal(before.availableToday,1);
  assert.equal(service.folderCounts()[deck.id].readingDue,1);
  assert.ok([topic.id,paused.id,locked.id,blank.id].includes(service.startDeck(deck.id,'reading').item.id));
  service.setPushEnabled(topic.id,false);
  service.setPushEnabled(paused.id,false);
  service.setPushEnabled(locked.id,false);
  service.setPushEnabled(blank.id,false);
  const sleeping=service.startDeck(deck.id,'reading');
  assert.equal(sleeping.item,null);
  assert.equal(sleeping.nextDueAt,release);
  assert.equal(summary().dueToday,0);
  now=release;
  service.invalidate();
  assert.equal(service.refresh().item.id,buried.id);
  assert.equal(summary().availableToday,1);
 }finally{db.close();}
});


test('撤销加入复习还原原有待办到期和搁置时间',async()=>{
 const db=repo();
 try{
  const deck=folder(db),service=await StudyService.create(db,()=>base);
  const card=ready(db,service,deck.id);
  service.setEnabled(card.id,false);
  db.query('UPDATE reading_state SET due_at=?,buried_until=?,reading_position=? WHERE node_id=?')
    .run(base+86400000,base+3600000,12,card.id);
  const before=()=>db.query('SELECT enabled,due_at,buried_until,reading_position FROM reading_state WHERE node_id=?').get(card.id);
  const original=before();
  const change=service.setEnabled(card.id,true);
  service.restoreEnabledBatch([change],true);
  assert.deepEqual(before(),original);
 }finally{db.close();}
});

test('直属父卡三个命令默认空，旧整组默认释放，手动重绑后可重开',async()=>{
 const ids=['parentTopic','parentCloze','parentExtract'];
 const keys=['Alt+Q','Alt+W','Alt+E'];
 const prior=Object.fromEntries(ids.map((id,i)=>[id,keys[i]]));
 const values=source=>ids.map(id=>source[id]);
 const empty=['','',''];
 assert.deepEqual(values(DEFAULT_SHORTCUTS),empty);
 assert.deepEqual(values(normalizeShortcuts(null,true)),empty);
 assert.deepEqual(values(normalizeShortcuts({parentTopic:'Ctrl+Alt+9'},true)),['Ctrl+Alt+9','','']);
 assert.deepEqual(values(normalizeShortcuts({...prior,parentExtract:'F8'},true)),['Alt+Q','Alt+W','F8']);
 assert.equal(normalizeShortcuts({extract:'Alt+Q'},true).extract,'Alt+Q');
 assert.equal(DEFAULT_SHORTCUTS.relatedCard,'Alt+R');
 const db=repo();
 try{
  db.setSetting('shortcuts',{...DEFAULT_SHORTCUTS,...prior,creationShortcutVersion:1});
  const service=await StudyService.create(db);
  const config=service.config();
  assert.deepEqual(values(config.shortcuts),empty);
  await service.saveConfig({settings:config.settings,shortcuts:{...config.shortcuts,...prior}});
  assert.deepEqual(values((await StudyService.create(db)).config().shortcuts),keys);
  await service.saveConfig({settings:config.settings,shortcuts:DEFAULT_SHORTCUTS});
  assert.deepEqual(values(service.config().shortcuts),empty);
 }finally{db.close()}
});
