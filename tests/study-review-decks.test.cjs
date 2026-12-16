const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join,resolve}=require('node:path');
const {Worker}=require('node:worker_threads');
const {CardCatalog,DatabaseClient,Repository,StudyService,listOptimizationDecks,retentionReport}=require('../dist/storage-test.cjs');

function root(t){
  const dir=mkdtempSync(join(tmpdir(),'kasaneri-study-decks-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}

function create(repository,kind,parentId,title){
  return repository.create({kind,parentId,title,content:'题目',answer:kind==='cloze'?'答案':''}).node;
}

const submit=(snapshot,answer)=>({sessionId:snapshot.sessionId,token:snapshot.item.token,revision:snapshot.item.revision,...answer});

test('review quotas follow the review forest, including both new and review usage in sibling decks',async t=>{
  const repository=new Repository(join(root(t),'library'));
  try{
    const now=Date.now(),todo=create(repository,'folder',null,'待办');
    const parent=repository.zones.createContainer('review','复习父牌组');
    const first=repository.zones.createContainer('review','复习子牌组甲',parent);
    const second=repository.zones.createContainer('review','复习子牌组乙',parent);
    const study=await StudyService.create(repository,()=>now);
    const add=(deck,mature)=>{
      const card=create(repository,'cloze',todo.id,'检测');
      study.register(card.id);
      study.setEnabled(card.id,true);
      repository.zones.moveCards('review',[card.id],deck);
      if(mature){
        const {state}=repository.query('SELECT state FROM review_cards WHERE node_id=?').get(card.id);
        const next={...JSON.parse(state),state:2,stability:6,stabilityFast:6,reps:2,difficulty:5,lastReviewAt:new Date(now-86400000)};
        repository.query('UPDATE review_cards SET stage=2,state=? WHERE node_id=?').run(JSON.stringify(next),card.id);
      }
      return card;
    };
    const a=add(first,false);
    const b=add(second,false);
    const mature=add(first,true);
    const remaining=add(second,true);
    const config=study.config();
    await study.saveConfig({...config,settings:{...config.settings,enableShortTerm:false,newCardsIgnoreReviewLimit:true,learnAheadMinutes:0,rescheduleOnChange:false}});
    await study.saveDeckConfig({folderId:todo.id,overrides:{newPerDay:0,reviewPerDay:0}});
    await study.saveDeckConfig({folderId:parent,overrides:{newPerDay:1,reviewPerDay:1}});
    assert.equal(study.deckConfig(first).effective.newPerDay,1);
    let snapshot=study.start(parent,'cards');
    assert.equal(snapshot.counts.new,1);
    assert.equal(snapshot.counts.review,1);
    const seen=[];
    while(snapshot.item){
      seen.push(snapshot.item.id);
      snapshot=study.grade(submit(snapshot,{rating:4}));
    }
    assert.equal(seen.length,2);
    assert.ok(seen.some(id=>id===a.id||id===b.id));
    assert.ok(seen.some(id=>id===mature.id||id===remaining.id));
    assert.equal(study.startDeck(second,'cards').item,null);
    await study.saveDeckConfig({folderId:parent,overrides:{newPerDay:2,reviewPerDay:2}});
    assert.ok(study.start(parent,'cards').item);
    assert.equal(repository.getNode(a.id).folderId,todo.id);
  }finally{repository.close();}
});

test('all-cards review includes the default deck and runs independently of the reading slot',async t=>{
  const repository=new Repository(join(root(t),'library'));
  try{
    const folder=create(repository,'folder',null,'待办');
    const cards=create(repository,'cloze',folder.id,'检测');
    const todo=create(repository,'material',folder.id,'提取');
    const study=await StudyService.create(repository);
    study.setEnabled(cards.id,true);
    const review=study.start(null,'cards');
    const reading=study.startDeck(folder.id,'reading');
    assert.equal(review.item.id,cards.id);
    assert.equal(reading.item.id,todo.id);
    assert.equal(study.snapshot('cards').item.token,review.item.token);
    assert.equal(study.refreshIfActive(reading.sessionId).item.token,reading.item.token);
    const read=study.grade(submit(reading,{action:'read'}));
    assert.equal(read.completed,1);
    assert.equal(study.snapshot('cards').item.token,review.item.token);
    const buried=study.buryActive(submit(review,{}));
    assert.equal(buried.study.sessionId,review.sessionId);
    const restored=study.undoBury(buried.change,review.sessionId);
    const paused=study.pauseActive(submit(restored,{}));
    const resumed=study.undoPause(paused.change,review.sessionId);
    assert.equal(resumed.item.id,cards.id);
    assert.equal(study.snapshot('reading').completed,1);
    const graded=study.grade(submit(resumed,{rating:4}));
    assert.equal(graded.completed,1);
    assert.equal(study.undo(resumed.item.token,review.sessionId).item.id,cards.id);
    assert.equal(study.undo(reading.item.token,reading.sessionId).item.id,todo.id);
    study.stop('cards');
    assert.equal(study.refreshIfActive(review.sessionId),null);
    assert.equal(study.snapshot().sessionId,reading.sessionId);
  }finally{repository.close();}
});

test('worker addresses both session slots by mode or id and refreshes the review forest after a local deck edit',{timeout:10000},async t=>{
  const worker=new Worker(resolve('dist/worker.cjs'),{workerData:{libraryDir:join(root(t),'library')}});
  const client=new DatabaseClient(worker,()=>{});
  const req=(...args)=>client.request(...args);
  try{
    await client.ready;
    const {node:folder}=await req('create',{kind:'folder',title:'待办'});
    const {node:card}=await req('create',{kind:'cloze',parentId:folder.id,title:'检测',content:'题目',answer:'答案'});
    const {node:material}=await req('create',{kind:'material',parentId:folder.id,title:'提取',content:'正文'});
    const deck=await req('zoneCreateContainer',{zone:'review',title:'独立牌组'});
    await req('zoneMoveCards',{zone:'review',cardIds:[card.id],containerId:deck});
    await req('setStudyEnabled',{id:card.id,enabled:true});
    const review=await req('reviewStart',{mode:'cards',folderId:deck});
    const reading=await req('reviewStart',{mode:'reading',folderId:folder.id});
    assert.equal(review.item.id,card.id);
    assert.equal(reading.item.id,material.id);
    assert.equal((await req('reviewDeckCounts'))[deck].total,1);
    assert.equal((await req('reviewRefresh',{mode:'cards'})).sessionId,review.sessionId);
    assert.equal((await req('reviewRefresh',{sessionId:reading.sessionId})).sessionId,reading.sessionId);
    const focused=await req('reviewFocus',{id:card.id,mode:'cards'});
    await req('reviewGrade',submit(focused,{rating:4}));
    assert.equal((await req('reviewUndo',{sessionId:review.sessionId})).item.id,card.id);
    await req('reviewStop',{mode:'cards'});
    assert.equal(await req('reviewRefresh',{sessionId:review.sessionId}),null);
    assert.equal((await req('reviewRefresh')).sessionId,reading.sessionId);
  }finally{await client.close();}
});

test('answer previews, leech handling, card info and rescheduling use each assigned review deck',async t=>{
  const repository=new Repository(join(root(t),'library'));
  try{
    const now=new Date(2026,11,3,12).getTime();
    const todo=create(repository,'folder',null,'待办');
    const parent=repository.zones.createContainer('review','复习父牌组');
    const low=repository.zones.createContainer('review','低记忆率',parent);
    const high=repository.zones.createContainer('review','高记忆率');
    const study=await StudyService.create(repository,()=>now);
    const config=study.config();
    await study.saveConfig({...config,settings:{...config.settings,enableShortTerm:true,reviewFuzz:false,
      learningStepFuzz:false,loadBalance:false,rescheduleOnChange:false}});
    await study.saveDeckConfig({folderId:todo.id,overrides:{desiredRetention:.92,learningSteps:['1m'],leechAction:'tag'}});
    await study.saveDeckConfig({folderId:low,overrides:{desiredRetention:.8,learningSteps:['2m','8m'],leechThreshold:1,leechAction:'suspend'}});
    await study.saveDeckConfig({folderId:high,overrides:{desiredRetention:.95,learningSteps:['7m','20m'],leechThreshold:1,leechAction:'tag'}});
    const entries=[[low,2,'suspend'],[high,7,'tag']].map(([deck,step,leechAction])=>{
      const card=create(repository,'cloze',todo.id,'检测');
      study.register(card.id);
      repository.zones.moveCards('review',[card.id],deck);
      study.setEnabled(card.id,true);
      return {card,deck,step,leechAction};
    });
    for(const {card,deck,step} of entries){
      const preview=study.startDeck(deck,'cards').item.preview[0];
      assert.equal(preview.dueAt-now,step*60000);
      const {state}=repository.query('SELECT state FROM review_cards WHERE node_id=?').get(card.id);
      const mature={...JSON.parse(state),state:2,stability:20,stabilityFast:20,difficulty:5,reps:5,
        lastReviewAt:new Date(now-2*86400000),dueAt:new Date(now)};
      require('./seed-review-history.cjs')(repository,card.id,mature);
      repository.query('UPDATE review_cards SET stage=2,state=?,due_at=? WHERE node_id=?').run(JSON.stringify(mature),now,card.id);
    }
    const due=id=>repository.query('SELECT due_at FROM review_cards WHERE node_id=?').get(id).due_at;
    assert.equal(study.rescheduleCards(parent),1);
    assert.equal(due(entries[1].card.id),now);
    assert.equal(study.rescheduleCards(high),1);
    assert.ok(due(entries[0].card.id)>due(entries[1].card.id));
    assert.equal(study.rescheduleCards(high),0);
    for(const {card,deck,leechAction} of entries){
      repository.query('UPDATE review_cards SET due_at=? WHERE node_id=?').run(now,card.id);
      const snapshot=study.startDeck(deck,'cards');
      study.grade(submit(snapshot,{rating:1}));
      const row=repository.query('SELECT details FROM review_log WHERE node_id=? ORDER BY reviewed_at DESC LIMIT 1').get(card.id);
      assert.equal(JSON.parse(row.details).deckId,deck);
      const info=study.cardInfo({id:card.id});
      assert.equal(info.settings.leechAction,leechAction);
      assert.ok(info.reviewDeckPath.includes(deck===low?'复习父牌组 / 低记忆率':'高记忆率'));
      assert.ok(info.tags.includes('leech'));
      assert.equal(info.reviewEnabled,leechAction==='tag');
    }
  }finally{repository.close();}
});

test('counts, catalog, statistics and training use review membership and preserve the directory tree',async t=>{
  const repository=new Repository(join(root(t),'library'));
  try{
    const now=Date.now(),directory=create(repository,'folder',null,'目录父级');
    const review=repository.zones.createContainer('review','复习父级');
    const child=repository.zones.createContainer('review','复习子级',review);
    const system=repository.zones.createContainer('system','体系父级');
    const systemChild=repository.zones.createContainer('system','体系子级',system);
    const study=await StudyService.create(repository,()=>now);
    const cards=['新卡甲','新卡乙','挂起'].map(title=>create(repository,'cloze',directory.id,title));
    const outside=create(repository,'cloze',directory.id,'牌组外卡');
    const extract=create(repository,'material',directory.id,'提取');
    for(const node of [...cards,outside])study.register(node.id);
    repository.zones.moveCards('review',cards.map(card=>card.id),child);
    repository.zones.moveCards('system',[extract.id],systemChild);
    for(const card of cards.slice(0,2))study.setEnabled(card.id,true);
    await study.saveDeckConfig({folderId:review,overrides:{newPerDay:1,reviewPerDay:2}});
    const counts=study.reviewDeckCounts();
    for(const id of [review,child])assert.deepEqual(counts[id],{
      new:1,learning:0,review:0,readingDue:0,fsrsDue:2,total:3,
    });
    assert.equal(counts['review-deck:default'].total,1);
    assert.equal(counts[directory.id],undefined);

    const catalog=new CardCatalog(repository);
    const ids=input=>new Set(catalog.list(input).items.map(row=>row.id));
    const selected=new Set(cards.map(card=>card.id));
    assert.deepEqual(ids({folderId:review}),selected);
    assert.deepEqual(ids({folderId:system}),new Set([extract.id]));
    assert.deepEqual(ids({query:'deck:复习父级'}),selected);
    assert.deepEqual(ids({query:'deck:"复习父级 / 复习子级"'}),selected);
    assert.deepEqual(ids({query:'-deck:复习父级'}),new Set([outside.id,extract.id]));
    assert.deepEqual(ids({query:'deck:目录父级'}),new Set([...selected,outside.id,extract.id]));
    assert.equal(repository.getNode(cards[0].id).folderId,directory.id);
    assert.equal(repository.getNode(extract.id).parentId,directory.id);

    const write=repository.query(`INSERT INTO review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details)
      VALUES(?,?,?,3,'fixture',?,'{}','{}')`);
    for(const [card,count] of [[cards[0],50],[outside,49]]){
      const at=now-3*86400000;
      const before=JSON.stringify({state:2,lastReviewAt:new Date(at-2*86400000)});
      for(let i=0;i<count;i++)write.run(card.id+':'+i,card.id,at+i,before);
    }
    assert.deepEqual(listOptimizationDecks(repository).map(row=>({...row})),[{folderId:review,title:'复习父级',count:50},{folderId:child,title:'复习子级',count:50}]);
    assert.equal(retentionReport(repository,{folderId:review,now}).overall.total,50);
    const statistics=study.statistics({folderId:review});
    assert.equal(statistics.summary.total,3);
    assert.equal(statistics.buttons.good,50);
    assert.equal(study.statistics({folderId:directory.id}).buttons.good,99);
  }finally{repository.close();}
});
