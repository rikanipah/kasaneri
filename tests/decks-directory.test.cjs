const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,mkdirSync}=require('node:fs'),os=require('node:os');
const {resolve,join}=require('node:path');
const {Repository,StudyService,DirectoryProjection,CardCatalog,DEFAULT_SETTINGS}=require('../dist/storage-test.cjs');
// 单测按「学习卡必须等到点」的语义编写；学习提前限制默认 20 会让这些断言失效，测试里统一关掉，另有一条用例单独验证它。
DEFAULT_SETTINGS.learnAheadMinutes=0;DEFAULT_SETTINGS.directoryDispersion=false;DEFAULT_SETTINGS.learningStepFuzz=false;DEFAULT_SETTINGS.reviewFuzz=false;
const parent=os.tmpdir();mkdirSync(parent,{recursive:true});
const repository=()=>new Repository(mkdtempSync(join(parent,'decks-')));
const create=(db,kind,parentId=null,title=kind)=>db.create({kind,parentId,title}).node;
function ready(db,service,parentId,kind='cloze'){
 const node=create(db,kind,parentId);db.save({id:node.id,revision:0,content:'检测 [...] 内容',answer:kind==='cloze'?'答案':''});service.register(node.id);if(kind==='cloze')service.setEnabled(node.id,true);return node;
}
const grade=(service,snapshot,rating=4)=>service.grade({sessionId:snapshot.sessionId,token:snapshot.item.token,revision:snapshot.item.revision,rating});

test('指定牌组包含子牌组，计数、短期卡、移出和撤销都保留范围',async()=>{
 const db=repository(),now=Date.now()+1000;
 try{
  const deck=create(db,'folder',null,'指定牌组'),sub=create(db,'folder',deck.id,'子牌组'),other=create(db,'folder',null,'其他牌组');
  const service=await StudyService.create(db,()=>now);
  const previous=ready(db,service,other.id),original=service.start();
  assert.equal(original.item.id,previous.id);
  grade(service,original,3);
  const urgent=ready(db,service,other.id);
  db.query('UPDATE review_cards SET stage=1 WHERE node_id=?').run(urgent.id);
  const local=ready(db,service,deck.id),nested=ready(db,service,sub.id),future=ready(db,service,sub.id);
  const futureAt=now+60000;
  db.query('UPDATE review_cards SET due_at=?,stage=2 WHERE node_id=?').run(futureAt,future.id);

  const first=service.startDeck(deck.id);
  assert.equal(first.folderId,deck.id);assert.equal(first.folderTitle,deck.title);assert.equal(first.counts.new,2);
  assert.ok([local.id,nested.id].includes(first.item.id));
  assert.equal(service.undo(original.item.token).item.id,first.item.id);
  db.move(first.item.id,other.id);
  await service.hierarchyChanged();
  assert.throws(()=>grade(service,first,3),/移出/);
  const second=service.refresh();
  assert.equal(second.item.id,first.item.id===local.id?nested.id:local.id);
  const finished=grade(service,second,3);
  assert.equal(finished.item,null);assert.equal(finished.nextDueAt,futureAt);
  assert.equal(service.start().item.id,urgent.id);
 }finally{db.close();}
});

test('review availability decreases after grading and rolls up through the review deck tree',async()=>{
 const db=repository();
 try{
  const folder=create(db,'folder',null,'待办');
  const root=db.zones.createContainer('review','语言');
  const words=db.zones.createContainer('review','词义',root);
  const sound=db.zones.createContainer('review','读音',root);
  const service=await StudyService.create(db);
  for(const [deck,total] of [[words,7],[sound,3]]){
   const ids=Array.from({length:total},()=>ready(db,service,folder.id).id);
   db.zones.moveCards('review',ids,deck);
  }
  const count=id=>service.startDeck(id).counts.new;
  assert.equal(count(root),10);
  await service.saveDeckConfig({folderId:words,overrides:{newPerDay:5}});
  assert.equal(count(words),5);
  assert.equal(count(sound),3);
  assert.equal(count(root),8);
  grade(service,service.startDeck(words),3);
  assert.equal(count(words),4);
  assert.equal(count(root),7);
  await service.saveDeckConfig({folderId:root,overrides:{newPerDay:6}});
  assert.equal(count(root),5);
  assert.equal(count(words),4);
  await service.saveDeckConfig({folderId:words,overrides:{newPerDay:0}});
  assert.equal(count(words),0);
  assert.equal(count(root),3);
 }finally{db.close();}
});

test('nested folders keep nearest ownership, reject cycles, and promote children without losing review history',async()=>{
 const db=repository();try{
  const a=create(db,'folder',null,'A'),b=create(db,'folder',a.id,'B'),c=create(db,'folder',b.id,'C'),other=create(db,'folder',null,'Other');
  const service=await StudyService.create(db),topic=ready(db,service,b.id,'topic'),card=ready(db,service,topic.id),deep=ready(db,service,c.id);
  assert.equal(db.getNode(card.id).folderId,b.id);assert.equal(db.getNode(deep.id).folderId,c.id);
  assert.throws(()=>create(db,'folder',topic.id),/文件夹/);assert.throws(()=>db.move(a.id,c.id),/下级/);assert.throws(()=>db.move(b.id,b.id),/自身/);
  const before=db.getNode(card.id);grade(service,service.start());
  const logs=db.query('SELECT * FROM review_log').all(),state=db.query('SELECT state FROM review_cards WHERE node_id=?').get(card.id).state;
  db.move(b.id,other.id);await service.hierarchyChanged();
  assert.equal(db.getNode(b.id).parentId,other.id);assert.equal(db.getNode(card.id).folderId,b.id);assert.equal(db.getNode(deep.id).folderId,c.id);
  const counts=service.counts();assert.equal(counts[a.id].new,0);assert.equal(counts[other.id].new,counts[b.id].new);assert.ok(counts[other.id].new>=1);
  // 1.121：删文件夹＝文件夹和里面所有内容一起进垃圾桶（不再「子项上移到上级」）
  db.remove(b.id);await service.hierarchyChanged();
  assert.equal(db.getNode(b.id),null);assert.equal(db.getNode(topic.id),null);assert.equal(db.getNode(c.id),null);
  assert.equal(db.getNode(card.id),null);assert.equal(db.getNode(deep.id),null);
  assert.deepEqual(db.query('SELECT * FROM review_log').all(),logs);assert.deepEqual(db.query('PRAGMA foreign_key_check').all(),[]);
  // 恢复文件夹：整棵子树一起回来，父子关系与复习历史原样保留
  db.trashRestore(b.id);await service.hierarchyChanged();
  assert.equal(db.getNode(b.id).parentId,other.id);assert.equal(db.getNode(topic.id).parentId,b.id);
  assert.equal(db.getNode(c.id).parentId,b.id);assert.equal(db.getNode(card.id).folderId,b.id);assert.equal(db.getNode(deep.id).folderId,c.id);
  assert.equal(db.getNode(card.id).content,before.content);assert.equal(db.query('SELECT state FROM review_cards WHERE node_id=?').get(card.id).state,state);
  assert.deepEqual(db.query('SELECT * FROM review_log').all(),logs);
  db.move(c.id,null);assert.equal(db.getNode(c.id).parentId,null);
 }finally{db.close();}
});

test('deck settings inherit, override, follow folder moves and persist independently of global defaults',async()=>{
 const db=repository();try{
  const a=create(db,'folder',null,'A'),b=create(db,'folder',a.id,'B'),c=create(db,'folder',b.id,'C'),other=create(db,'folder',null,'Other');
  let service=await StudyService.create(db);
  await service.saveDeckConfig({folderId:a.id,overrides:{desiredRetention:.95,enableShortTerm:false}});
  assert.equal(service.deckConfig(c.id).effective.desiredRetention,.95);assert.equal(service.deckConfig(c.id).inheritedFrom,'A');
  assert.equal(service.deckConfig(a.id).effective.enableShortTerm,false);
  assert.equal(service.deckConfig(b.id).inherited.enableShortTerm,false);
  assert.equal(service.deckConfig(b.id).effective.enableShortTerm,false);
  await service.saveDeckConfig({folderId:b.id,overrides:{maximumInterval:50,enableShortTerm:false}});
  assert.equal(service.deckConfig(b.id).effective.enableShortTerm,false);
  assert.equal(service.deckConfig(c.id).effective.enableShortTerm,false);
  assert.equal(service.deckConfig(c.id).effective.maximumInterval,50);assert.equal(service.deckConfig(c.id).effective.desiredRetention,.95);
  const config=service.config();await service.saveConfig({settings:{...config.settings,desiredRetention:.8,maximumInterval:200},shortcuts:config.shortcuts});
  assert.equal(service.deckConfig(other.id).effective.desiredRetention,.8);assert.equal(service.deckConfig(c.id).effective.desiredRetention,.95);assert.equal(service.deckConfig(a.id).effective.maximumInterval,200);
  db.move(b.id,other.id);await service.hierarchyChanged();assert.equal(service.deckConfig(c.id).effective.desiredRetention,.8);assert.equal(service.deckConfig(c.id).effective.maximumInterval,50);
  assert.equal(service.deckConfig(b.id).effective.enableShortTerm,false);
  assert.equal(service.deckConfig(c.id).effective.enableShortTerm,false);
  await service.saveDeckConfig({folderId:b.id,overrides:null});assert.equal(service.deckConfig(c.id).effective.maximumInterval,200);
  assert.equal(service.deckConfig(b.id).effective.enableShortTerm,true);
  await assert.rejects(()=>service.saveDeckConfig({folderId:'missing',overrides:{}}),/不存在/);
  await assert.rejects(()=>service.saveDeckConfig({folderId:a.id,overrides:{desiredRetention:1}}),/范围/);
  const path=db.dataDir;db.close();const reopened=new Repository(path);try{
   service=await StudyService.create(reopened);assert.equal(service.deckConfig(a.id).effective.desiredRetention,.95);assert.equal(service.deckConfig(c.id).effective.maximumInterval,200);
  }finally{reopened.close();}
 }finally{try{db.close();}catch{}}
});

test('parent daily allowances are shared by descendants even when studying a child directly',async()=>{
 const db=repository(),now=Date.now()+1000;
 try{
  const parent=create(db,'folder',null,'Parent'),a=create(db,'folder',parent.id,'A'),b=create(db,'folder',parent.id,'B');
  const other=create(db,'folder',null,'Other');
  const deck=db.zones.createContainer('review','Parent');
  const deckA=db.zones.createContainer('review','A',deck),deckB=db.zones.createContainer('review','B',deck);
  const outsideDeck=db.zones.createContainer('review','Other');
  const service=await StudyService.create(db,()=>now);
  const reviewDeckByFolder=new Map([[a.id,deckA],[b.id,deckB],[other.id,outsideDeck]]);
  const enroll=folderId=>{
   const card=ready(db,service,folderId);
   db.zones.moveCards('review',[card.id],reviewDeckByFolder.get(folderId));
   return card;
  };
  const configuration=service.config();
  await service.saveConfig({...configuration,settings:{...configuration.settings,rescheduleOnChange:false}});
  await service.saveDeckConfig({folderId:deck,overrides:{newPerDay:2,reviewPerDay:1,desiredRetention:.75}});
  await service.saveDeckConfig({folderId:deckA,overrides:{newPerDay:9,reviewPerDay:9,maximumInterval:365}});
  await service.saveDeckConfig({folderId:deckB,overrides:{newPerDay:null,reviewPerDay:null}});
  assert.equal(service.deckConfig(deckA).effective.desiredRetention,.75);
  assert.equal(service.deckConfig(deckB).effective.desiredRetention,.75);
  const mature=folderId=>{
   const card=enroll(folderId),row=db.query('SELECT state FROM review_cards WHERE node_id=?').get(card.id);
   const state={...JSON.parse(row.state),state:2,stability:2,stabilityFast:2,difficulty:5,reps:1,lastReviewAt:new Date(now-86400000),dueAt:new Date(now)};
   db.query('UPDATE review_cards SET stage=2,due_at=?,state=? WHERE node_id=?').run(now,JSON.stringify(state),card.id);
   return card;
  };
  enroll(a.id);mature(a.id);
  enroll(b.id);enroll(b.id);const reviewInB=mature(b.id);
  const outside=enroll(other.id);service.invalidate();
  const config=service.config();
  await service.saveConfig({...config,settings:{...config.settings,newPerDay:0,reviewPerDay:0}});
  assert.equal(service.start().item,null);
  await service.saveConfig({...config,settings:{...config.settings,newCardsIgnoreReviewLimit:true,applyAllParentLimits:true}});
  let snapshot=service.startDeck(deckA);
  assert.equal(snapshot.counts.new,1);assert.equal(snapshot.counts.review,1);
  while(snapshot.item)snapshot=grade(service,snapshot);
  assert.equal(snapshot.completed,2);
  snapshot=service.startDeck(deckB);
  assert.equal(snapshot.counts.new,1);assert.equal(snapshot.counts.review,0);
  assert.equal(snapshot.item.state,'new');
  snapshot=grade(service,snapshot);assert.equal(snapshot.item,null);
  assert.equal(service.startDeck(deck).item,null);
  snapshot=service.startDeck(outsideDeck);assert.equal(snapshot.item.id,outside.id);
  snapshot=grade(service,snapshot);assert.equal(snapshot.item,null);
  await service.saveDeckConfig({folderId:deck,overrides:{newPerDay:4,reviewPerDay:2,desiredRetention:.85}});
  assert.equal(service.deckConfig(deckA).effective.desiredRetention,.85);
  assert.equal(service.deckConfig(deckB).effective.desiredRetention,.85);
  snapshot=service.startDeck(deckB);
  assert.equal(snapshot.counts.new,1);assert.equal(snapshot.counts.review,1);
  const ids=new Set();while(snapshot.item){ids.add(snapshot.item.id);snapshot=grade(service,snapshot);}
  assert.equal(ids.size,2);assert.ok(ids.has(reviewInB.id));
 }finally{db.close();}
});

test('unlimited is distinct from zero and legacy zeros are migrated only once',async()=>{
 const db=repository(),path=db.dataDir;
 let reopened;
 try{
  const parent=create(db,'folder',null,'Parent'),child=create(db,'folder',parent.id,'Child');
  db.setSetting('studySettings',{newPerDay:0,reviewPerDay:17});
  db.query('INSERT INTO deck_settings(folder_id,overrides,updated_at) VALUES(?,?,?)').run(child.id,JSON.stringify({newPerDay:9,reviewPerDay:0}),Date.now());
  let service=await StudyService.create(db);
  const config=service.config();
  assert.equal(config.settings.newPerDay,null);
  assert.equal(config.settings.reviewPerDay,17);
  assert.equal(config.settings.readingPerDay,null);
  assert.equal(service.deckConfig(child.id).effective.reviewPerDay,null);
  assert.equal(service.deckConfig(child.id).effective.newPerDay,9);
  await service.saveConfig({...config,settings:{...config.settings,newPerDay:0,readingPerDay:0}});
  await service.saveDeckConfig({folderId:child.id,overrides:{reviewPerDay:0}});
  db.close();
  reopened=new Repository(path);
  service=await StudyService.create(reopened);
  assert.equal(service.config().settings.newPerDay,0);
  assert.equal(service.config().settings.readingPerDay,0);
  assert.equal(service.deckConfig(child.id).effective.reviewPerDay,0);
 }finally{if(reopened)reopened.close();else try{db.close();}catch{}}
});

test('To-do daily limits honor parent allowances and skipping does not use a slot',async()=>{
 const db=repository();let now=Date.now()+1000;
 try{
  const parent=create(db,'folder',null,'Parent'),a=create(db,'folder',parent.id,'A'),b=create(db,'folder',parent.id,'B');
  const outside=create(db,'folder',null,'Outside'),service=await StudyService.create(db,()=>now);
  const first=ready(db,service,a.id,'topic'),second=ready(db,service,a.id,'topic');
  ready(db,service,b.id,'topic');ready(db,service,outside.id,'topic');
  service.setPriority(first.id,0);
  const config=service.config();
  assert.equal(config.settings.readingPerDay,null);
  await service.saveConfig({...config,settings:{...config.settings,readingPerDay:0}});
  assert.equal(service.start(null,'reading').item,null);
  await service.saveConfig(config);
  await service.saveDeckConfig({folderId:parent.id,overrides:{readingPerDay:1}});
  await service.saveDeckConfig({folderId:a.id,overrides:{readingPerDay:null}});
  await service.saveDeckConfig({folderId:b.id,overrides:{readingPerDay:9}});
  let snapshot=service.startDeck(a.id,'reading');
  assert.equal(snapshot.item.id,first.id);
  assert.equal(snapshot.counts.readingDue,1);
  const answer=action=>service.grade({sessionId:snapshot.sessionId,token:snapshot.item.token,revision:snapshot.item.revision,action});
  snapshot=answer('soon');
  assert.equal(snapshot.item.id,second.id);assert.equal(snapshot.counts.readingDue,1);
  snapshot=answer('later');
  assert.equal(snapshot.item,null);assert.equal(snapshot.counts.readingDue,0);
  assert.equal(service.startDeck(b.id,'reading').item,null);
  assert.equal(service.start(null,'reading').item.id,service.startDeck(outside.id,'reading').item.id);
  now+=86400000;
  assert.ok(service.startDeck(b.id,'reading').item);
 }finally{db.close();}
});

test('global FSRS uses each deck scheduler for preview and grading, while reading remains separate',async()=>{
 const {DefaultScheduler}=await import('ts-fsrs'),db=repository();const now=Date.now()+60000;
 try{
  const a=create(db,'folder',null,'A'),sub=create(db,'folder',a.id,'Sub'),b=create(db,'folder',null,'B');
  const deckA=db.zones.createContainer('review','A'),deckSub=db.zones.createContainer('review','Sub',deckA);
  const deckB=db.zones.createContainer('review','B'),service=await StudyService.create(db,()=>now);
  {const config=service.config();await service.saveConfig({settings:{...config.settings,loadBalance:false},shortcuts:config.shortcuts});}
  await service.saveDeckConfig({folderId:deckA,overrides:{desiredRetention:.75,maximumInterval:7,enableShortTerm:false}});
  await service.saveDeckConfig({folderId:deckB,overrides:{desiredRetention:.98,maximumInterval:1000,enableShortTerm:false}});
  const ca=ready(db,service,sub.id),cb=ready(db,service,b.id),topic=ready(db,service,a.id,'topic'),material=ready(db,service,b.id,'material');
  db.zones.moveCards('review',[ca.id],deckSub);db.zones.moveCards('review',[cb.id],deckB);
  const expectedIds=new Set([ca.id,cb.id]);let snapshot=service.start(a.id);
  assert.equal(snapshot.folderId,null);assert.equal(snapshot.mode,'cards');assert.equal(snapshot.counts.new,2);
  for(let i=0;i<2;i++){
   const id=snapshot.item.id;assert.ok(expectedIds.delete(id));const deckId=id===ca.id?deckSub:deckB,config=service.deckConfig(deckId).effective;
   const {wrapFsrs6Scheduler}=require('../dist/storage-test.cjs');
   const rawOracle=await DefaultScheduler({version:config.fsrsVersion||'FSRS-6',...config,enableFuzz:false,
    learningSteps:config.enableShortTerm?config.learningSteps:[],relearningSteps:config.enableShortTerm?config.relearningSteps:[],allowModelOverride:false});
   const oracle=(config.fsrsVersion||'FSRS-6')==='FSRS-6'?wrapFsrs6Scheduler(rawOracle):rawOracle;
   const raw=JSON.parse(db.query('SELECT state FROM review_cards WHERE node_id=?').get(id).state),card={...raw,stability:raw.stability??0,stabilityFast:raw.stabilityFast??raw.stability??0,difficulty:raw.difficulty??0,dueAt:new Date(raw.dueAt),lastReviewAt:null};
   const alignDay=ms=>{const d=new Date(ms);d.setUTCHours(4,0,0,0);if(d.getTime()>ms)d.setUTCDate(d.getUTCDate()-1);return d.getTime();};
   const reviewDue=card=>{
    const date=new Date(alignDay(now));date.setUTCDate(date.getUTCDate()+Math.max(1,Math.round(card.scheduledDays)));return date.getTime();
   };
   for(const preview of snapshot.item.preview){
    const expectedCard=oracle.review({card,grade:preview.rating,now:new Date(now)}).card;
    assert.equal(preview.dueAt,expectedCard.state===2?reviewDue(expectedCard):expectedCard.dueAt.getTime());
   }
   const expected=oracle.review({card,grade:4,now:new Date(now)}).card;snapshot=grade(service,snapshot);
   expected.dayLearning=0;
   if(expected.state===2){
    expected.dueAt=new Date(reviewDue(expected));
    expected.algorithmIntervalDays=expected.scheduledDays;
    expected.algorithmRoundedDays=Math.min(config.maximumInterval,Math.max(1,Math.round(expected.scheduledDays)));
    const due=new Date(alignDay(now));due.setUTCDate(due.getUTCDate()+expected.algorithmRoundedDays);
    expected.algorithmDueAt=due.toISOString();
   }
   expected.finalIntervalDays=expected.state===2
    ?Math.round((alignDay(expected.dueAt.getTime())-alignDay(now))/86400000):(expected.dueAt.getTime()-now)/86400000;
   assert.deepEqual(JSON.parse(db.query('SELECT state FROM review_cards WHERE node_id=?').get(id).state),JSON.parse(JSON.stringify(expected)));
   const details=JSON.parse(db.query('SELECT details FROM review_log WHERE node_id=?').get(id).details);assert.equal(details.deckId,deckId);assert.deepEqual(details.settings,config);
  }
  assert.equal(snapshot.item,null);assert.equal(expectedIds.size,0);assert.equal(service.counts()[a.id].new,0);assert.equal(service.counts()[a.id].readingDue,1);
  snapshot=service.start(null,'reading');const reads=new Set([topic.id,material.id]);
  while(snapshot.item){assert.ok(reads.delete(snapshot.item.id));snapshot=service.grade({sessionId:snapshot.sessionId,token:snapshot.item.token,revision:snapshot.item.revision,action:'read'});}
  assert.equal(reads.size,0);assert.equal(db.query('SELECT count(*) n FROM reading_log').get().n,2);assert.equal(db.query('SELECT count(*) n FROM review_log').get().n,2);
 }finally{db.close();}
});

test('color filters only show selected kinds, never add topic parents, and empty hides cards',()=>{
 const db=repository();try{
  const nodes=[['f',null,'folder'],['sub','f','folder'],['t','f','topic'],['g1','t','material'],['g2','g1','material'],['c','g2','cloze'],['uncle','g1','material'],['solo','f','topic'],['subcard','sub','cloze']]
   .map(([id,parentId,kind],position)=>({id,parentId,sourceId:null,kind,title:id,content:'body '+id,answer:kind==='cloze'?'answer':'',anchor:null,position}));
  db.importData(nodes,'filter-test');const projection=new DirectoryProjection(db),before=db.query('SELECT * FROM nodes ORDER BY id').all();
  const ids=(parentId,types)=>projection.children({parentId,types}).items.map(node=>node.id);
  const removal=projection.removalRoots(['t','c','solo','solo','missing']);
  assert.equal(removal.selected,3);
  assert.deepEqual(removal.roots.map(node=>node.id),['t','solo']);
  assert.ok(removal.roots[0].hasChildren);
  assert.deepEqual(projection.removalRoots(['f','t','c']).roots.map(node=>node.id),['f']);
  // 只选蓝：检测卡直接落到所属文件夹，不再把上面的主题/提取作为上下文带出来
  assert.deepEqual(ids(null,['cloze']),['f']);assert.deepEqual(ids('f',['cloze']),['sub','c']);
  assert.deepEqual(ids('sub',['cloze']),['subcard']);
  assert.deepEqual(projection.path('c',['cloze']).map(node=>node.id),['f','c']);
  // 只选绿：主题 t 不出现，g1 挂到文件夹 f 下；提取之间的父子仍保留
  assert.deepEqual(ids('f',['material']),['sub','g1']);assert.deepEqual(ids('g1',['material']),['g2','uncle']);
  assert.deepEqual(ids('f',['topic']),['sub','t','solo']);
  assert.deepEqual(ids('g2',['material','cloze']),['c']);
  assert.deepEqual(projection.path('c',['material','cloze']).map(node=>node.id),['f','g1','g2','c']);
  // 三色全关：只留文件夹，不再回退成“显示全部”
  assert.deepEqual(ids('f',[]),['sub']);assert.deepEqual(projection.path('c',[]).map(node=>node.id),['f']);
  assert.deepEqual(projection.path('c',['topic']).map(node=>node.id),['f']);
  assert.deepEqual(db.query('SELECT * FROM nodes ORDER BY id').all(),before);
  const catalog=new CardCatalog(db);assert.equal(catalog.list({folderId:'f',kind:'cloze'}).total,2);assert.equal(catalog.list({folderId:'sub'}).total,1);
  for(let i=0;i<320;i++)create(db,'cloze','g2','page '+i);projection.invalidate();let cursor=null,count=0;
  do{const page=projection.children({parentId:'f',types:['cloze'],cursor});for(const item of page.items){assert.equal('content'in item,false);assert.equal('answer'in item,false);}count+=page.items.length;cursor=page.cursor;}while(cursor);
  assert.equal(count,322,'子文件夹 sub + c + 320 张检测卡');
  const branches=new Map(projection.branches(['cloze']).map(branch=>[branch.parentId,branch.items]));
  assert.deepEqual(branches.get(null).map(node=>node.id),['f']);
  const fItems=branches.get('f');assert.equal(fItems.filter(node=>node.kind==='cloze').length,321);
  assert.ok(fItems.every(node=>node.kind!=='topic'),'蓝筛选不附带主题父级');
  assert.ok(fItems.every(node=>!('content'in node)&&!('answer'in node)));
  // 1.121：删除提取（g2）＝它和里面 321 张检测卡片一起进垃圾桶，恢复时整棵子树回来
  const foldersBefore=db.query("SELECT count(*) n FROM nodes WHERE kind='folder' AND deleted_at IS NULL").get().n;
  db.remove('g2');projection.invalidate();
  assert.deepEqual(ids('g1',['material']),['uncle']);assert.deepEqual(projection.path('c',['cloze']).map(node=>node.id),[]);
  db.trashRestore('g2');projection.invalidate();
  assert.deepEqual(projection.path('c',['material','cloze']).map(node=>node.id),['f','g1','g2','c']);
  assert.equal(Number(db.query("SELECT count(*) n FROM nodes WHERE parent_id='g2' AND deleted_at IS NULL").get().n),321,'321 张子卡片整批回来');
  assert.equal(db.query("SELECT count(*) n FROM nodes WHERE kind='folder' AND deleted_at IS NULL").get().n,foldersBefore,'恢复不产生重名/多余文件夹');
 }finally{db.close();}
});

test('directory projection falls back for missing or cyclic hidden parents',()=>{
 const db=repository();try{
  const first=create(db,'folder'),second=create(db,'folder');
  const hiddenA=create(db,'topic',first.id),hiddenB=create(db,'material',hiddenA.id);
  const cardA=create(db,'cloze',hiddenB.id),cardB=create(db,'cloze',second.id);
  db.query('UPDATE nodes SET parent_id=? WHERE id=?').run(hiddenB.id,hiddenA.id);
  db.query('UPDATE nodes SET parent_id=? WHERE id=?').run(hiddenB.id,cardB.id);
  const projection=new DirectoryProjection(db);
  assert.deepEqual(projection.path(cardA.id,['cloze']).map(node=>node.id),[first.id,cardA.id]);
  assert.deepEqual(projection.path(cardB.id,['cloze']).map(node=>node.id),[second.id,cardB.id]);
  db.query('UPDATE nodes SET deleted_at=? WHERE id=?').run(new Date().toISOString(),hiddenB.id);
  projection.invalidate();
  assert.deepEqual(projection.path(cardA.id,['cloze']).map(node=>node.id),[first.id,cardA.id]);
  assert.deepEqual(projection.path(cardB.id,['cloze']).map(node=>node.id),[second.id,cardB.id]);
 }finally{db.close();}
});

test('hiding topics keeps the selected extract hierarchy',()=>{
 const db=repository();try{
  const f=create(db,'folder',null,'f'),m1=create(db,'material',f.id,'m1'),t=create(db,'topic',m1.id,'t'),m2=create(db,'material',t.id,'m2'),c=create(db,'cloze',m2.id,'c');
  const projection=new DirectoryProjection(db),ids=(parentId,types)=>projection.children({parentId,types}).items.map(node=>node.id);
  assert.deepEqual(ids(f.id,['material']),[m1.id],'主题 t 隐藏后，m1 落到文件夹');
  assert.deepEqual(ids(m1.id,['material']),[m2.id],'m2 仍挂在 m1 下，不和 m1 并列');
  assert.deepEqual(projection.path(m2.id,['material']).map(node=>node.id),[f.id,m1.id,m2.id]);
  assert.deepEqual(ids(m1.id,['material','cloze']),[m2.id],'检测卡不抢提取的层级');
  assert.deepEqual(ids(m2.id,['material','cloze']),[c.id]);
 }finally{db.close();}
});

test('schema 3 upgrade adds deck settings without changing saved bodies, settings, assets or study history',async()=>{
 const db=repository();let reopened;try{
  const f=create(db,'folder'),service=await StudyService.create(db),card=ready(db,service,f.id);grade(service,service.start());db.setSetting('custom-sentinel',{keep:true});
  const names=['nodes','settings','assets','creation_undo','review_cards','review_log','reading_state','reading_log','study_operations'];
  const snapshot=Object.fromEntries(names.map(name=>[name,db.query('SELECT * FROM '+name+' ORDER BY rowid').all()]));
  db.db.exec('DROP TABLE card_dependency_overrides;DROP TABLE card_relations;DROP TABLE deck_settings;DROP TABLE IF EXISTS trash;DROP TRIGGER folder_parent_insert;DROP TRIGGER folder_parent_update;DROP INDEX folders_parent;ALTER TABLE reading_state DROP COLUMN reading_position;ALTER TABLE reading_state DROP COLUMN postponed_at;PRAGMA user_version=3');
  const path=db.dataDir;db.close();reopened=new Repository(path);assert.equal(reopened.info().schemaVersion,47);
  for(const name of names)assert.deepEqual(reopened.query('SELECT * FROM '+name+' ORDER BY rowid').all(),snapshot[name],name);
  assert.equal(reopened.query('PRAGMA integrity_check').get().integrity_check,'ok');assert.deepEqual(reopened.query('PRAGMA foreign_key_check').all(),[]);
 }finally{try{db.close();}catch{}reopened?.close();}
});

test('review and reading availability each use their own scoped override and exclude future cards',async()=>{
 const db=repository(),now=Date.now()+1000;
 try{
  const parent=create(db,'folder',null,'Parent'),child=create(db,'folder',parent.id,'Child');
  const reviewParent=db.zones.createContainer('review','Review parent');
  const reviewChild=db.zones.createContainer('review','Review child',reviewParent);
  const service=await StudyService.create(db,()=>now),cfg=service.config();
  const due=ready(db,service,child.id),future=ready(db,service,child.id);
  db.zones.moveCards('review',[due.id,future.id],reviewChild);
  const reading=create(db,'topic',child.id,'Reading');
  db.save({id:reading.id,revision:reading.revision,content:'Reading',answer:''});service.register(reading.id);
  db.query('UPDATE review_cards SET due_at=? WHERE node_id=?').run(now+60000,future.id);
  await service.saveDeckConfig({folderId:parent.id,overrides:{readingPerDay:5}});
  await service.saveDeckConfig({folderId:reviewParent,overrides:{newPerDay:5,reviewPerDay:5}});
  await service.saveConfig({settings:{...cfg.settings,newPerDay:0,reviewPerDay:0,readingPerDay:0},shortcuts:cfg.shortcuts});
  for(const [folder,deck] of [[parent,reviewParent],[child,reviewChild]]){
   const counts=service.folderCounts()[folder.id];
   assert.equal(counts.readingDue,1);
   const review=service.startDeck(deck,'cards');
   assert.equal(review.item?.id,due.id);
   assert.equal(review.counts.new,1);
   const todo=service.startDeck(folder.id,'reading');
   assert.equal(todo.item?.id,reading.id);
   assert.equal(todo.counts.readingDue,counts.readingDue);
  }
  assert.equal(service.start(null,'cards').item,null);
  assert.equal(service.start(null,'reading').item,null);
 }finally{db.close();}
});

test('folder-local projection matches full-tree filtering across folders, paging and truncation',()=>{
 const db=repository();try{
  const a=create(db,'folder',null,'A'),b=create(db,'folder',null,'B'),sub=create(db,'folder',a.id,'sub');
  const tA=create(db,'topic',a.id,'tA'),mA=create(db,'material',tA.id,'mA'),cA=create(db,'cloze',mA.id,'cA'),soloA=create(db,'cloze',a.id,'soloA');
  const mSub=create(db,'material',sub.id,'mSub'),cSub=create(db,'cloze',mSub.id,'cSub');
  const tB=create(db,'topic',b.id,'tB'),cB=create(db,'cloze',tB.id,'cB');
  const projection=new DirectoryProjection(db),ids=(parentId,types,extra={})=>projection.children({parentId,types,...extra}).items.map(node=>node.id);
  assert.deepEqual(ids(null,['cloze']),[a.id,b.id]);
  assert.deepEqual(ids(a.id,['cloze']),[sub.id,cA.id,soloA.id]);
  assert.deepEqual(ids(sub.id,['cloze']),[cSub.id]);
  assert.deepEqual(ids(cA.id,['cloze']),[]);
  assert.deepEqual(ids(null,[]),[a.id,b.id]);
  assert.deepEqual(ids(a.id,[]),[sub.id]);
  assert.deepEqual(ids(a.id,['material']),[sub.id,mA.id]);
  assert.deepEqual(ids(a.id,['topic','material']),[sub.id,tA.id]);
  const folder=(parentId,types)=>projection.children({parentId,types}).items;
  const clozeRows=folder(a.id,['cloze']);
  assert.deepEqual(clozeRows.map(node=>node.hasChildren),[true,false,false]);
  assert.equal(folder(a.id,[])[0].hasChildren,false,'空筛选只看子文件夹，不带出卡片子项');
  assert.deepEqual(folder(a.id,['material']).map(node=>node.hasChildren),[true,false],'子文件夹按可见卡种探测 hasChildren');
  assert.deepEqual(projection.path(cA.id,['cloze']).map(node=>node.id),[a.id,cA.id]);
  assert.deepEqual(projection.path(cSub.id,['cloze']).map(node=>node.id),[a.id,sub.id,cSub.id]);
  assert.deepEqual(projection.path(cB.id,['topic','material']).map(node=>node.id),[b.id]);
  const paged=[];let cursor=null;
  do{const page=projection.children({parentId:a.id,types:['cloze'],limit:1,cursor});assert.ok(page.items.length<=1);paged.push(...page.items.map(node=>node.id));cursor=page.cursor;}while(cursor);
  assert.deepEqual(paged,[sub.id,cA.id,soloA.id],'游标分页与整页顺序一致');
  const capped=new Map(projection.branches(['cloze'],5).map(branch=>[branch.parentId,branch.items]));
  assert.equal([...capped.values()].flat().length,5,'分支总量被上限截断');
  assert.deepEqual(capped.get(null).map(node=>node.id),[a.id,b.id]);
  assert.deepEqual(capped.get(a.id).map(node=>node.id),[sub.id,cA.id,soloA.id]);
  const late=create(db,'cloze',a.id,'late');
  assert.deepEqual(ids(a.id,['cloze']),[sub.id,cA.id,soloA.id],'未失效前继续用缓存投影');
  projection.invalidate();
  assert.deepEqual(ids(a.id,['cloze']),[sub.id,cA.id,soloA.id,late.id],'失效后立刻反映新增卡片');
  assert.deepEqual(projection.branches(['cloze']).find(branch=>branch.parentId===b.id).items.map(node=>node.id),[cB.id]);
  assert.deepEqual(ids(b.id,['cloze']),[cB.id]);
  assert.deepEqual(ids(tA.id,['cloze']),[]);
  assert.deepEqual(ids(mA.id,['cloze']),[],'隐藏父级下的检测卡直接落到文件夹，不挂在隐藏节点下');
  assert.deepEqual(ids(mA.id,['material','cloze']),[cA.id]);
  assert.ok(mSub.id);
 }finally{db.close();}
});

test('待办树按未展开后代的最新创建时间汇总，分页和展开全部一致，文件夹与原记录不改写', t => {
  const db = repository();
  t.after(() => db.close());
  const folder = create(db, 'folder', null, '学科');
  const a = create(db, 'topic', folder.id, '甲');
  const b = create(db, 'topic', folder.id, '乙');
  const inner = create(db, 'material', a.id, '下级');
  const leaf = create(db, 'cloze', inner.id, '子卡');
  const stamp = db.query('UPDATE nodes SET created_at=?,updated_at=? WHERE id=?');
  for (const [i, node] of [a, inner, b, leaf].entries()) {
    const created = new Date(1000 + i).toISOString();
    stamp.run(created,created,node.id);
  }
  const tree = new DirectoryProjection(db);
  const first = tree.children({parentId: folder.id, limit: 1});
  const second = tree.children({parentId: folder.id, cursor: first.cursor, limit: 1});
  const times = new Map([...first.items, ...second.items].map(row => [row.id, row.branchTime]));
  assert.equal(times.get(a.id), 1003);
  assert.equal(times.get(b.id), 1002);
  assert.equal(tree.children({parentId: folder.id, types:['topic']}).items.find(n => n.id === a.id).branchTime, 1003);
  const all = tree.branches().flatMap(group => group.items);
  assert.equal(all.find(n => n.id === inner.id).branchTime, 1003);
  assert.equal(all.find(n => n.id === folder.id).branchTime, undefined);
  assert.equal(Date.parse(db.query('SELECT updated_at FROM nodes WHERE id=?').get(a.id).updated_at), 1000);
  db.save({id:b.id, revision:0, content:'新正文', answer:''});
  assert.equal(tree.children({parentId:folder.id}).items.find(n => n.id === b.id).branchTime,1002);
  assert.equal(Date.parse(db.query('SELECT created_at FROM nodes WHERE id=?').get(a.id).created_at),1000);
  assert.ok(Date.parse(db.query('SELECT updated_at FROM nodes WHERE id=?').get(b.id).updated_at)>1003);
  db.query('UPDATE nodes SET deleted_at=? WHERE id=?').run(new Date().toISOString(), leaf.id);
  assert.equal(tree.children({parentId:folder.id}).items.find(n => n.id === a.id).branchTime, 1001);
});
