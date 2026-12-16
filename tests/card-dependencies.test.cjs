const assert=require('node:assert/strict');
const {test}=require('node:test');
const {mkdtempSync,mkdirSync}=require('node:fs'),os=require('node:os');
const {join,resolve}=require('node:path');
const {Repository,CardRelations,CardDependencies,StudyService,DEFAULT_SETTINGS}=require('../dist/storage-test.cjs');
// 单测按「学习卡必须等到点」的语义编写；学习提前限制默认 20 会让这些断言失效，测试里统一关掉
DEFAULT_SETTINGS.learnAheadMinutes=0;DEFAULT_SETTINGS.directoryDispersion=false;DEFAULT_SETTINGS.learningStepFuzz=false;DEFAULT_SETTINGS.reviewFuzz=false;

function library(){
  const root=os.tmpdir();
  mkdirSync(root,{recursive:true});
  return new Repository(join(mkdtempSync(join(root,'dependencies-')),'library'));
}
function ready(db,node){
  db.save({id:node.id,revision:node.revision,content:'问题',answer:'答案'});
  return node;
}
function review(service,item,rating){
  return service.grade({sessionId:service.snapshot().sessionId,token:item.token,revision:item.revision,rating});
}

test('先修只认手动：建卡/搬家/改类型都不再自动写 require，手动加才生效',()=>{
  const db=library();
  try{
    const folder=db.create({kind:'folder',title:'牌组'}).node;
    const otherFolder=db.create({kind:'folder',title:'另一牌组'}).node;
    const parent=db.create({kind:'cloze',parentId:folder.id,title:'父检测卡'}).node;
    const child=db.create({kind:'cloze',parentId:parent.id,title:'子检测卡'}).node;  // 目录里是父子
    const rows=()=>db.query('SELECT prerequisite_id AS p,dependent_id AS d,mode,origin FROM card_dependency_overrides').all();
    assert.deepEqual(rows().map(r=>({...r})),[],'建卡不自动写先修');
    // 搬进搬出也不写
    db.move(child.id,otherFolder.id);
    assert.deepEqual(rows().map(r=>({...r})),[],'搬家不自动写先修');
    db.move(child.id,parent.id,undefined,undefined,true);
    assert.deepEqual(rows().map(r=>({...r})),[],'移回也不写');
    // 手动加：先修行出现，锁父卡
    const dependencies=new CardDependencies(db);
    dependencies.setOverride(parent.id,child.id,'require',null);
    assert.deepEqual(rows().map(r=>({...r})),[{p:child.id,d:parent.id,mode:'require',origin:'manual'}]);
    assert.deepEqual(dependencies.blocked(),new Set([parent.id]));
    // 手动取消（ignore）也不影响目录树
    dependencies.setOverride(parent.id,child.id,'ignore','require');
    assert.deepEqual(dependencies.blocked(),new Set());
    assert.equal(db.getNode(child.id).parentId,parent.id);
  }finally{db.close();}
});

test('整库保存与恢复：手动先修配置保留，跨链接的先修仍拒绝成环',()=>{
  let db=library();
  try{
    const folder=db.create({kind:'folder',title:'牌组'}).node;
    const parent=db.create({kind:'cloze',parentId:folder.id,title:'父卡'}).node;
    const bridge=db.create({kind:'cloze',parentId:folder.id,title:'手动先修'}).node;
    // 四张卡同层：目录树里不构成父子，下面全走手动设置那条路径
    const legacyIgnore=db.create({kind:'cloze',parentId:folder.id,title:'旧版已忽略'}).node;
    const child=db.create({kind:'cloze',parentId:folder.id,title:'手动指定的子卡'}).node;
    const insert=db.query("INSERT INTO card_dependency_overrides(prerequisite_id,dependent_id,mode) VALUES(?,?,?)");
    // 旧版遗留的 ignore 现在不参与先修判定
    insert.run(parent.id,legacyIgnore.id,'ignore');
    insert.run(parent.id,bridge.id,'require');
    insert.run(bridge.id,child.id,'require');
    db.db.exec('PRAGMA user_version=12;');
    const directory=db.dataDir;
    db.close();
    db=new Repository(directory);

    const dependencies=new CardDependencies(db);
    assert.equal(db.info().schemaVersion,47);
    assert.deepEqual(dependencies.list(parent.id),[],'父卡没有先修');
    assert.deepEqual(dependencies.list(legacyIgnore.id),[]);
    assert.equal(dependencies.list(bridge.id)[0].id,parent.id);
    assert.equal(dependencies.list(child.id)[0].id,bridge.id);
    assert.deepEqual(dependencies.blocked(),new Set([bridge.id,child.id]));
    // parent → bridge → child 已经成链，再把 child 设成父卡的先修就成环
    assert.throws(()=>dependencies.setOverride(parent.id,child.id,'require'),/循环/);
    dependencies.setOverride(child.id,bridge.id,null);
    dependencies.setOverride(bridge.id,parent.id,null);
    assert.deepEqual(dependencies.blocked(),new Set());
  }finally{db.close();}
});

test('先修关系的解锁由评分决定，闭库重开后仍按评分判定',()=>{
  const db=library();
  try{
    const parent=db.create({kind:'cloze',parentId:db.ensureDefaultFolder(),title:'父卡'}).node;
    const relations=new CardRelations(db);
    const child=relations.createChild(parent.id,'子卡').node;
    const dependencies=new CardDependencies(db);
    dependencies.setOverride(parent.id,child.id,'require',null);
    assert.equal(dependencies.list(parent.id)[0].id,child.id);
    assert.deepEqual(dependencies.blocked(),new Set([parent.id]));
    // 先修是独立设置：删掉记忆关系也不影响它
    relations.remove(child.id,{parentId:parent.id,childId:child.id,kind:'memory'});
    assert.equal(dependencies.list(parent.id)[0].id,child.id);
    dependencies.setOverride(parent.id,child.id,null,'require');
    assert.deepEqual(dependencies.list(parent.id),[]);
    assert.deepEqual(dependencies.blocked(),new Set());
  }finally{db.close();}
});

test('待办卡片的先修依赖：准入后仍按先修判断，并排除已删除卡片',async()=>{
  const db=library(),now=Date.now();
  try{
    const folder=db.create({kind:'folder',title:'牌组'}).node;
    const parent=ready(db,db.create({kind:'cloze',parentId:folder.id,title:'父卡'}).node);
    const extra=ready(db,db.create({kind:'cloze',parentId:folder.id,title:'第二先修'}).node);
    const child=ready(db,new CardRelations(db).createChild(parent.id,'子卡').node);
    const dependencies=new CardDependencies(db);
    dependencies.setOverride(parent.id,child.id,'require');
    dependencies.setOverride(parent.id,extra.id,'require');
    const study=await StudyService.create(db,()=>now);
    {const cfg=study.config();await study.saveConfig({settings:{...cfg.settings,enableShortTerm:false,prerequisiteReviewDays:1},shortcuts:cfg.shortcuts});}
    study.setEnabled(child.id,true);study.setEnabled(extra.id,true);
    const getState=id=>db.query('SELECT * FROM review_cards WHERE node_id=?').get(id);
    const unchanged=getState(parent.id);
    const first=study.start().item;
    const second=review(study,first,3).item;
    assert.ok(dependencies.blocked().has(parent.id));
    review(study,second,4);
    assert.ok(!dependencies.blocked().has(parent.id));

    const current=getState(first.id).state;
    const alternative={...JSON.parse(current),lastReviewAt:new Date(now+5000).toISOString(),stability:1};
    db.query(`INSERT INTO review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state)
      VALUES(?,?,?,?,?,'null',?)`).run('inactive-conflict',first.id,now+5000,1,'fsrs:test',JSON.stringify(alternative));
    assert.equal(dependencies.list(parent.id).find(card=>card.id===first.id).rating,3);
    assert.ok(!dependencies.blocked().has(parent.id));

    study.undo(second.token);
    assert.ok(dependencies.blocked().has(parent.id));
    assert.deepEqual(getState(parent.id),unchanged);
  }finally{db.close();}
});

test('Anki 历史按导入排程的最近复习时间匹配并排除手动改期',async()=>{
  const db=library(),last=Date.UTC(2026,10,12,8,0,0);
  try{
    const folder=db.create({kind:'folder',title:'牌组'}).node;
    const parent=db.create({kind:'cloze',parentId:folder.id,title:'父卡'}).node;
    const child=ready(db,new CardRelations(db).createChild(parent.id,'子卡').node);
    await StudyService.create(db,()=>last+60000);
    const state=JSON.parse(db.query('SELECT state FROM review_cards WHERE node_id=?').get(child.id).state);
    db.query('UPDATE review_cards SET state=?,stage=2,enabled=1,due_at=? WHERE node_id=?')
      .run(JSON.stringify({...state,state:2,lastReviewAt:new Date(last).toISOString(),dueAt:new Date(last+4*86400000).toISOString()}),
        last+4*86400000,child.id);
    const insert=db.query(`INSERT INTO review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details)
      VALUES(?,?,?,?,'anki:historical','null','null',?)`);
    for(const [id,ms,rating,type] of [['real',300,4,1],['manual',600,1,4],['another',2500,1,1]]){
      insert.run(id,child.id,last+ms,rating,JSON.stringify({anki:{type}}));
    }
    const dependencies=new CardDependencies(db);
    dependencies.setOverride(parent.id,child.id,'require');
    assert.equal(dependencies.list(parent.id)[0].rating,4);
    assert.ok(!dependencies.blocked().has(parent.id));
  }finally{db.close();}
});

test('先修关系在待办和复习里都生效，撤销与待办暂停不动先修',async()=>{
  const db=library(),now=Date.now(),futureAt=now+7*86400000;
  try{
    const folder=db.create({kind:'folder',title:'牌组'}).node;
    const make=title=>ready(db,db.create({kind:'cloze',parentId:folder.id,title}).node);
    const urgent=make('紧急学习');
    const future=make('尚未到期');
    const pending=make('待办');
    const paused=make('人工暂停');
    const memory=new CardRelations(db);
    const prerequisite=ready(db,memory.createChild(urgent.id,'先修').node);
    const dependencies=new CardDependencies(db);
    dependencies.setOverride(urgent.id,prerequisite.id,'require');
    for(const dependent of [future,pending,paused])dependencies.setOverride(dependent.id,prerequisite.id,'require');
    const study=await StudyService.create(db,()=>now);
    const unlock=study.config();await study.saveConfig({settings:{...unlock.settings,enableShortTerm:false,prerequisiteReviewDays:1,buryNew:false,buryReview:false,buryLearning:false},shortcuts:unlock.shortcuts});
    for(const card of [prerequisite,urgent,future])study.setEnabled(card.id,true);
    study.setPushEnabled(paused.id,false);
    db.query('UPDATE review_cards SET stage=1 WHERE node_id=?').run(urgent.id);
    db.query('UPDATE review_cards SET due_at=? WHERE node_id=?').run(futureAt,future.id);
    const state=id=>db.query('SELECT * FROM review_cards WHERE node_id=?').get(id);
    const untouched=[urgent,future,paused].map(card=>state(card.id));

    // 取消待办先修后：待办队列不再被先修阻拦，即使暂停中的检测卡有未满足先修也能正常进入待办。
    const initialReading=study.start(null,'reading');
    assert.equal(initialReading.item.id,pending.id);
    assert.deepEqual(study.counts()[folder.id],{new:1,learning:0,review:0,readingDue:1,fsrsDue:1});
    const first=study.start().item;
    assert.equal(first.id,prerequisite.id);
    assert.equal(review(study,first,3).item.id,urgent.id);
    assert.deepEqual([urgent,future,paused].map(card=>state(card.id)),untouched);
    study.setEnabled(urgent.id,false);
    study.setPushEnabled(urgent.id,false);
    const afterUnlock=study.start();
    assert.equal(afterUnlock.item,null);
    assert.equal(afterUnlock.nextDueAt,Math.min(futureAt,Number(state(prerequisite.id).due_at)));
    const reading=study.start(null,'reading');
    assert.equal(reading.item.id,pending.id);
    assert.equal(reading.counts.readingDue,1);
    const added=study.setPrerequisite({id:pending.id,prerequisiteId:urgent.id,mode:'require',expected:null});
    assert.equal(added.blocked,true);
    assert.throws(()=>study.setPrerequisite({id:pending.id,prerequisiteId:urgent.id,mode:null,expected:null}),/已变化/);
    // 待办队列不受先修限制，仍可正常提交待办动作（此处先不消耗 pending，直接移除新增的先修后测撤销）。
    study.setPrerequisite({id:pending.id,prerequisiteId:urgent.id,mode:null,expected:'require'});

    const undone=study.undo(first.token);
    assert.equal(undone.mode,'cards');
    assert.equal(undone.item.id,prerequisite.id);
    const stillReadable=study.refresh('reading');
    assert.equal(stillReadable.item.id,pending.id);
    assert.equal(study.counts()[folder.id].readingDue,1);
    assert.deepEqual(state(future.id),untouched[1]);
    assert.deepEqual(state(paused.id),untouched[2]);
  }finally{db.close();}
});

test('先修与推送：未满足子卡的实体时间一致时，冲突保留双方原样',async()=>{
  const db=library();
  let now=Date.UTC(2026,10,12,8);
  try{
    const folder=db.create({kind:'folder',title:'牌组'}).node;
    const parent=ready(db,db.create({kind:'cloze',parentId:folder.id,title:'父卡'}).node);
    const memory=new CardRelations(db);
    const children=['第一子','第二子','笔记','暂停'].map(title=>ready(db,memory.createChild(parent.id,title).node));
    const study=await StudyService.create(db,()=>now);
    const seeded=new CardDependencies(db);
    for(const child of children)seeded.setOverride(parent.id,child.id,'require');
    // 本用例按「天」推进时间，明确关掉 1.133 起默认启用的短期学习步骤
    const baseConfig=study.config();
    await study.saveConfig({settings:{...baseConfig.settings,enableShortTerm:false,masteryReps:1,buryNew:false,buryReview:false,buryLearning:false},shortcuts:baseConfig.shortcuts});
    for(const card of [parent,...children])study.setEnabled(card.id,true);
    const state=id=>db.query('SELECT * FROM review_cards WHERE node_id=?').get(id);
    study.start();
    const pending=new Set(children.map(card=>card.id));
    while(pending.size){
      const item=study.snapshot().item;
      assert.ok(pending.delete(item?.id));
      review(study,item,4);
    }
    const first=study.snapshot().item;
    assert.equal(first.id,parent.id);
    review(study,first,3);
    const parentDue=Number(state(parent.id).due_at);
    study.setEnabled(children[3].id,false);
    // 本例只验证前三张先修的选中重来，暂停卡另测双锁。
    study.setPrerequisite({id:parent.id,prerequisiteId:children[3].id,mode:'ignore'});
    now=parentDue;
    const active=study.start(),input={sessionId:active.sessionId,token:active.item.token,revision:active.item.revision};
    assert.equal(active.item.id,parent.id);
    const choices=study.againDependents(input);
    assert.deepEqual(choices.map(card=>card.id),children.slice(0,3).map(card=>card.id));
    assert.ok(choices.every(card=>card.dueAt>now));
    const selected=choices.slice(0,2).map(({id,revision})=>({id,revision}));
    const affected=[parent,...children.slice(0,2)],before=affected.map(card=>state(card.id));
    const untouched=children.slice(2).map(card=>state(card.id));
    assert.throws(()=>study.grade({...input,rating:1,againChildren:[{...selected[0],revision:-1}]}),/已变化/);
    assert.deepEqual(affected.map(card=>state(card.id)),before);
    study.grade({...input,rating:1,againChildren:selected});
    assert.deepEqual(children.slice(2).map(card=>state(card.id)),untouched);
    const logged=db.query('SELECT * FROM review_log WHERE reviewed_at=?').all(now);
    assert.deepEqual(new Set(logged.map(row=>row.node_id)),new Set(affected.map(card=>card.id)));
    assert.ok(logged.every(row=>row.rating===1));
    assert.ok(logged.filter(row=>row.node_id!==parent.id).every(row=>JSON.parse(row.details).parentEventId===input.token));

    const child=selected[1].id,after=affected.map(card=>state(card.id));
    db.query('UPDATE review_cards SET due_at=due_at+1000 WHERE node_id=?').run(child);
    assert.throws(()=>study.undo(input.token),/已修改|又修改/);
    assert.deepEqual(affected.slice(0,2).map(card=>state(card.id)),after.slice(0,2));
    db.query('UPDATE review_cards SET due_at=? WHERE node_id=?').run(after[2].due_at,child);
    study.undo(input.token);
    for(const [i,card] of affected.entries()){
      const restored=state(card.id);
      assert.equal(restored.state,before[i].state);
      assert.equal(restored.due_at,before[i].due_at);
    }
    assert.equal(db.query('SELECT count(*) AS n FROM review_log WHERE reviewed_at=? AND undone_at=?').get(now,now).n,3);
  }finally{db.close();}
});
test('先修解锁按最终间隔达到四天判定',async()=>{
  const db=library();
  try{
    let now=Date.now()+60000;
    const folder=db.create({kind:'folder',title:'解锁测试'}).node;
    const parent=ready(db,db.create({kind:'cloze',parentId:folder.id,title:'先修卡'}).node);
    const memory=new CardRelations(db);
    const child=ready(db,memory.createChild(parent.id,'先修').node);
    const study=await StudyService.create(db,()=>now);
    const base=study.config();
    await study.saveConfig({settings:{...base.settings,enableShortTerm:false,loadBalance:false,reviewFuzz:false,prerequisiteReviewDays:4},shortcuts:base.shortcuts});
    study.setEnabled(parent.id,true);study.setEnabled(child.id,true);
    const dependencies=new CardDependencies(db);
    dependencies.setOverride(parent.id,child.id,'require');
    assert.ok(dependencies.blocked().has(parent.id),'还没复习过时先修被锁');
    const answer=rating=>{
      const snapshot=study.start();
      assert.equal(snapshot.item.id,child.id);
      study.grade({sessionId:snapshot.sessionId,token:snapshot.item.token,revision:snapshot.item.revision,rating});
      now=Number(db.query('SELECT due_at FROM review_cards WHERE node_id=?').get(child.id).due_at);
    };
    answer(3);
    assert.ok(dependencies.blocked().has(parent.id),'第一次良好的三天间隔未达到四天');
    answer(3);
    assert.ok(!dependencies.blocked().has(parent.id),'后续排程达到四天后解锁');
  }finally{db.close();}
});

test('改类型后，卡上那段高亮的颜色跟着类型走',async()=>{
  const db=library();
  try{
    const folder=db.create({kind:'folder',title:'牌组'}).node;
    const source=db.create({kind:'topic',parentId:folder.id,title:'来源'}).node;
    db.save({id:source.id,revision:source.revision,content:'理想气体的定义是模型',answer:''});
    const child=db.create({kind:'topic',parentId:source.id,title:'子主题'}).node;
    const study=await StudyService.create(db);
    db.setAnchor({id:child.id,from:0,to:4,sourceId:source.id,sourceRevision:db.getNode(source.id).revision});
    const highlight=()=>db.anchors(source.id).find(entry=>entry.id===child.id).anchor.highlight;
    assert.equal(highlight(),'topic');
    // 主题 → 检测卡：蓝色；存进库里的那个值也要一起改，别只改读出来的
    study.changeKind(child.id,'cloze');
    assert.equal(highlight(),'cloze');
    assert.equal(JSON.parse(db.query('SELECT anchor FROM nodes WHERE id=?').get(child.id).anchor).highlight,'cloze');
    // 检测卡 → 提取：绿色（material 的颜色名是 extract）
    study.changeKind(child.id,'material');
    assert.equal(highlight(),'extract');
    // 提取 → 主题：回到黄色
    study.changeKind(child.id,'topic');
    assert.equal(highlight(),'topic');
  } finally{db.close();}
});

test('改类型后，卡上那段高亮的颜色跟着类型走',async()=>{
  const db=library();
  try{
    const folder=db.create({kind:'folder',title:'牌组'}).node;
    const source=db.create({kind:'topic',parentId:folder.id,title:'来源'}).node;
    db.save({id:source.id,revision:source.revision,content:'理想气体的定义是模型',answer:''});
    const child=db.create({kind:'topic',parentId:source.id,title:'子主题'}).node;
    const study=await StudyService.create(db);
    db.setAnchor({id:child.id,from:0,to:4,sourceId:source.id,sourceRevision:db.getNode(source.id).revision});
    const highlight=()=>db.anchors(source.id).find(entry=>entry.id===child.id).anchor.highlight;
    assert.equal(highlight(),'topic');
    // 主题 → 检测卡：蓝色；存进库里的那个值也要一起改，别只改读出来的
    study.changeKind(child.id,'cloze');
    assert.equal(highlight(),'cloze');
    assert.equal(JSON.parse(db.query('SELECT anchor FROM nodes WHERE id=?').get(child.id).anchor).highlight,'cloze');
    // 检测卡 → 提取：绿色（material 的颜色名是 extract）
    study.changeKind(child.id,'material');
    assert.equal(highlight(),'extract');
    // 提取 → 主题：回到黄色
    study.changeKind(child.id,'topic');
    assert.equal(highlight(),'topic');
  } finally{db.close();}
});


test('定向直属筛选验证范围，能把旧来源重绑到答案区',()=>{
 const db=library();
 try{
  const folder=db.create({kind:'folder',title:'目录'}).node;
  const parent=db.create({kind:'topic',parentId:folder.id,content:'旧来源'}).node;
  const source=db.create({kind:'cloze',parentId:parent.id,content:'正面问句',answer:'答案区内容'}).node;
  const child=db.create({kind:'material',parentId:source.id,sourceId:parent.id,from:0,to:3,revision:parent.revision}).node;
  const sibling=db.create({kind:'topic',parentId:parent.id,content:'同级'}).node;
  const unrelated=db.create({kind:'topic',parentId:folder.id,content:'任意'}).node;
  const bind=(id,directoryScope,section='answer')=>db.setAnchor({id,directoryScope,section,from:0,to:3,
    sourceId:source.id,sourceRevision:source.revision});
  assert.equal(bind(child.id,'child').quote,'答案区');
  assert.equal(db.getNode(child.id).sourceId,source.id);
  assert.equal(db.getNode(child.id).anchor.section,'answer');
  assert.equal(db.getNode(child.id).parentId,source.id);
  assert.equal(db.anchors(parent.id).some(entry=>entry.id===child.id),false);
  assert.equal(bind(parent.id,'parent').quote,'答案区');
  assert.equal(bind(sibling.id,'sibling').quote,'答案区');
  assert.throws(()=>bind(unrelated.id,'sibling'),/所选直属范围/);
  assert.throws(()=>bind(child.id,'parent'),/所选直属范围/);
  assert.equal(bind(child.id,'child','question').quote,'正面问');
  assert.equal(db.getNode(child.id).anchor.section,undefined);
 }finally{db.close();}
});

test('memory prerequisite interval gates review queue only, rejects non-cloze edges and propagates relocking',async()=>{
 const db=library();let now=new Date(2026,11,1,12).getTime();
 try{
  const f=db.create({kind:'folder',title:'先修'}).node,parents=db.create({kind:'folder',title:'父卡'}).node;
  const a=ready(db,db.create({kind:'cloze',parentId:f.id,title:'A'}).node);
  const reading=ready(db,db.create({kind:'topic',parentId:f.id,title:'阅读卡'}).node);
  const parent=ready(db,db.create({kind:'cloze',parentId:parents.id,title:'父检测'}).node);
  const todo=ready(db,db.create({kind:'topic',parentId:parents.id,title:'父待办'}).node);
  const top=ready(db,db.create({kind:'cloze',parentId:parents.id,title:'上游父检测'}).node);
  const reviewDeck=db.zones.createContainer('review','检测先修牌组');
  db.setSetting('studySettings',{masteryReps:9});
  const study=await StudyService.create(db,()=>now);
  assert.equal(study.config().settings.masteryReps,9);
  assert.equal(study.config().settings.prerequisiteReviewDays,4);
  for(const node of [a,reading,parent,todo,top])study.register(node.id);
  db.zones.moveCards('review',[a.id],reviewDeck);
  study.setEnabled(a.id,true);study.setEnabled(parent.id,true);study.setEnabled(top.id,true);
  // 非检测卡不能建立先修关系
  assert.throws(()=>study.setPrerequisite({id:todo.id,prerequisiteId:a.id,mode:'require'}),/检测卡片/);
  assert.throws(()=>study.setPrerequisite({id:parent.id,prerequisiteId:reading.id,mode:'require'}),/检测卡片/);
  study.setPrerequisite({id:parent.id,prerequisiteId:a.id,mode:'require'});
  study.setPrerequisite({id:top.id,prerequisiteId:parent.id,mode:'require'});
  const memory=(node,days)=>{
   const before=JSON.parse(db.query('SELECT state FROM review_cards WHERE node_id=?').get(node.id).state);
   const due=new Date(now);due.setHours(4,0,0,0);due.setDate(due.getDate()+days);
   const state={...before,state:2,reps:1,lastReviewAt:new Date(now).toISOString(),
    dueAt:due.toISOString(),scheduledDays:1,finalIntervalDays:days};
   db.query('UPDATE review_cards SET state=?,stage=2,due_at=? WHERE node_id=?').run(JSON.stringify(state),due.getTime(),node.id);
   study.invalidate();
  };
  const locked=()=>{
   assert.equal(study.startDeck(parents.id,'cards').item,null);
   assert.equal(study.startDeck(parents.id,'reading').item?.id,todo.id,'待办队列始终不受先修锁定');
  };
  const unlocked=()=>{
   assert.ok(!new CardDependencies(db).blocked().has(parent.id));
   assert.ok(study.startDeck(parents.id,'cards').item);
   assert.equal(study.startDeck(parents.id,'reading').item?.id,todo.id);
  };
  memory(parent,4);memory(a,3);locked();
  memory(a,4);unlocked();
  assert.throws(()=>study.setPrerequisite({id:a.id,prerequisiteId:top.id,mode:'require'}),/循环/);
  // 暂停先修检测卡后，纯记忆锁立即重新锁定；恢复保留进度则解锁，重新学习则锁定
  const change=study.setEnabled(a.id,false);locked();
  study.setEnabled(a.id,true,'preserve');unlocked();
  study.setEnabled(a.id,false);locked();
  study.setEnabled(a.id,true,'new');locked();
  memory(a,4);unlocked();
  await study.saveDeckConfig({folderId:reviewDeck,overrides:{prerequisiteReviewDays:5}});locked();
  await study.saveDeckConfig({folderId:reviewDeck,overrides:{prerequisiteReviewDays:4}});unlocked();
  await study.saveDeckConfig({folderId:reviewDeck,overrides:null});
  const cfg=study.config();
  await study.saveConfig({settings:{...cfg.settings,prerequisiteReviewDays:5},shortcuts:cfg.shortcuts});locked();
  await study.saveConfig({settings:cfg.settings,shortcuts:cfg.shortcuts});unlocked();
  assert.ok(change.before.review.state);
 }finally{db.close();}
});

test('real pause and enrollment keep review prerequisite aligned while leaving todo unblocked',async()=>{
 const db=library();let now=new Date(2026,11,1,12).getTime();
 try{
  const source=db.create({kind:'folder',title:'Source'}).node,target=db.create({kind:'folder',title:'Parents'}).node;
  const child=ready(db,db.create({kind:'cloze',parentId:source.id,title:'Child'}).node);
  const parent=ready(db,db.create({kind:'cloze',parentId:target.id,title:'Review parent'}).node);
  const todo=ready(db,db.create({kind:'topic',parentId:target.id,title:'Todo card'}).node);
  const service=await StudyService.create(db,()=>now),cfg=service.config();
  await service.saveConfig({settings:{...cfg.settings,enableShortTerm:false,loadBalance:false,reviewFuzz:false,buryNew:false,buryReview:false,buryLearning:false},shortcuts:cfg.shortcuts});
  for(const card of [child,parent,todo])service.register(card.id);
  service.setEnabled(child.id,true);service.setEnabled(parent.id,true);
  service.setPrerequisite({id:parent.id,prerequisiteId:child.id,mode:'require'});
  const check=pass=>{
   assert.equal(service.cardInfo({id:parent.id}).prerequisites.cards[0].mastered,pass);
   assert.equal(service.startDeck(target.id,'cards').item?.id??null,pass?parent.id:null);
   assert.equal(service.startDeck(target.id,'reading').item?.id??null,todo.id,'待办不受先修影响');
   assert.equal(service.folderCounts()[target.id].readingDue,1);
  };
  check(false);
  const p=service.startDeck(source.id,'cards');review(service,p.item,4);check(true);
  assert.ok(service.cardInfo({id:child.id}).intervalDays>=4);
  const history=()=>db.query('SELECT count(*) AS n FROM review_log WHERE node_id=? AND undone_at IS NULL').get(child.id).n;
  const remembered=history();
  // 暂停先修检测卡 → 未处于复习中，先修锁生效
  service.setEnabled(child.id,false);check(false);
  const pending=service.startDeck(source.id,'reading');
  assert.equal(pending.item.id,child.id);
  service.grade({sessionId:pending.sessionId,token:pending.item.token,revision:pending.item.revision,action:'dismiss'});
  assert.equal(service.cardInfo({id:child.id}).pushEnabled,false);
  assert.equal(service.cardInfo({id:child.id}).reviewEnabled,false);
  // 暂停中的检测卡即便在待办里完成，也不解锁记忆先修（只有处于复习中且间隔达标才算掌握）
  check(false);
  service.undo(pending.item.token);
  assert.equal(service.cardInfo({id:child.id}).pushEnabled,true);
  check(false);
  for(const mode of ['preserve','new']){
   const change=service.setEnabled(child.id,true,mode);check(mode==='preserve');
   assert.equal(service.cardInfo({id:child.id}).pushEnabled,false);
   assert.equal(history(),remembered);
   service.restoreEnabledBatch([change],true);check(false);
   assert.equal(service.cardInfo({id:child.id}).pushEnabled,true);
  }
 }finally{db.close();}
});

test('a transitive prerequisite relocks queued review cards before presentation',async()=>{
 const db=library(),now=new Date(2026,11,1,12).getTime();
 try{
  const deck=title=>db.create({kind:'folder',title}).node;
  const source=deck('Memory source'),middle=deck('Bridge source');
  const add=(folder,kind,title)=>ready(db,db.create({kind,parentId:folder.id,title}).node);
  const child=add(source,'cloze','Memory prerequisite'),bridge=add(middle,'cloze','Bridge prerequisite');
  const study=await StudyService.create(db,()=>now),cfg=study.config();
  await study.saveConfig({settings:{...cfg.settings,enableShortTerm:false,loadBalance:false,reviewFuzz:false},shortcuts:cfg.shortcuts});
  study.setEnabled(child.id,true);study.setEnabled(bridge.id,true);
  const grade=(snapshot,answer)=>study.grade({sessionId:snapshot.sessionId,token:snapshot.item.token,revision:snapshot.item.revision,...answer});
  grade(study.startDeck(source.id,'cards'),{rating:4});
  grade(study.startDeck(middle.id,'cards'),{rating:4});
  study.setPrerequisite({id:bridge.id,prerequisiteId:child.id,mode:'require'});
  const target=deck('cards'),leader=add(target,'cloze','First'),parent=add(target,'cloze','Dependent'),fallback=add(target,'cloze','Last');
  await study.hierarchyChanged();
  for(const node of [leader,parent,fallback]){
   study.register(node.id);
   study.setEnabled(node.id,true);
  }
  study.setPrerequisite({id:parent.id,prerequisiteId:bridge.id,mode:'require'});
  const initial=study.startDeck(target.id,'cards');
  assert.equal(initial.item?.id,leader.id);
  assert.ok(study.sessions.cards.queue.includes(parent.id),'the dependent has already entered this session queue');
  study.setEnabled(child.id,false);
  const info=study.cardInfo({id:parent.id}).prerequisites;
  assert.equal(info.blocked,true);
  assert.equal(info.cards[0].mastered,true,'its immediate prerequisite has passed its own threshold');
  assert.equal(info.cards[0].blocked,true,'the upstream failure still blocks the dependent');
  assert.equal(grade(initial,{rating:3}).item?.id,fallback.id);
  assert.equal(grade(study.snapshot(),{rating:3}).item,null);
  study.setEnabled(child.id,true,'preserve');
  const reopened=study.refresh();
  assert.equal(reopened.item?.id,parent.id);
  study.setEnabled(child.id,false);
  assert.throws(()=>grade(reopened,{rating:3}),/先修卡尚未掌握/);
  assert.equal(study.refresh().item,null);
  study.setEnabled(child.id,true,'preserve');
 }finally{db.close();}
});
