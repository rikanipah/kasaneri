const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,rmSync}=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {DefaultScheduler}=require('ts-fsrs');
const {Repository,StudyService}=require('../dist/storage-test.cjs');

function seasonalBoundary(now,step,expectedDue,expectedInterday,expectedCutoff,hour=4){
  return async()=>{
    const oldTimezone=process.env.TZ;
    process.env.TZ='America/New_York';
    const directory=mkdtempSync(join(tmpdir(),'kasaneri-study-day-'));
    const repository=new Repository(directory);
    try{
      const time=Date.parse(now),service=await StudyService.create(repository,()=>time),config=service.config();
      await service.saveConfig({settings:{...config.settings,dayStartHour:hour,enableShortTerm:true,
        learningSteps:['1m',step],learningStepFuzz:false},shortcuts:config.shortcuts});
      const deck=repository.create({kind:'folder',title:'Study day'}).node;
      await service.hierarchyChanged();
      const card=repository.create({kind:'cloze',parentId:deck.id,title:'Question'}).node;
      repository.save({id:card.id,revision:0,content:'Question',answer:'Answer'});
      service.register(card.id);service.setEnabled(card.id,true);
      const snapshot=service.startDeck(deck.id,'cards');
      service.grade({sessionId:snapshot.sessionId,token:snapshot.item.token,revision:snapshot.item.revision,rating:3});
      const row=repository.query('SELECT day_learning,due_at,state FROM review_cards WHERE node_id=?').get(card.id);
      assert.equal(row.day_learning,expectedInterday);
      assert.equal(row.due_at,Date.parse(expectedDue));
      assert.ok(row.due_at>time,'learning cannot become due in the past');
      const persisted=JSON.parse(row.state);
      assert.equal(persisted.dayLearning,expectedInterday);
      assert.equal(persisted.finalIntervalDays,expectedInterday?1:(row.due_at-time)/86400000);
      service.setEnabled(card.id,false);
      const reading=service.startDeck(deck.id,'reading');
      assert.equal(reading.item.pushPreview.later,Date.parse(expectedCutoff),'later follows the next UTC cutoff');
      service.bury(card.id,'reading');
      for(const table of ['reading_state','review_cards']){
        assert.equal(repository.query('SELECT buried_until FROM '+table+' WHERE node_id=?').get(card.id).buried_until,
          Date.parse(expectedCutoff),'bury follows the UTC cutoff');
      }
    }finally{
      repository.close();
      rmSync(directory,{recursive:true,force:true});
      if(oldTimezone===undefined)delete process.env.TZ;else process.env.TZ=oldTimezone;
    }
  };
}

test('spring DST uses the next UTC cutoff for interday learning, later and bury',
  seasonalBoundary('2026-03-07T12:00:00Z','16.5h','2026-03-08T04:00:00Z',1,'2026-03-08T04:00:00Z'));
test('fall DST keeps same-day learning in the future and buries until the UTC cutoff',
  seasonalBoundary('2026-10-31T12:00:00Z','14.5h','2026-11-01T02:30:00Z',0,'2026-11-01T04:00:00Z'));

test('spring DST keeps the UTC cutoff hour on the following day',
  seasonalBoundary('2026-03-08T03:10:00Z','23h','2026-03-09T02:00:00Z',1,'2026-03-09T02:00:00Z',2));

test('learn ahead respects persisted interday classification and daily limits',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'kasaneri-learning-quota-')),repository=new Repository(directory);
  const now=Date.UTC(2026,11,1,3,55),due=now+15*60000;
  try{
    const service=await StudyService.create(repository,()=>now),config=service.config();
    await service.saveConfig({settings:{...config.settings,dayStartHour:4,learnAheadMinutes:20,reviewPerDay:0},shortcuts:config.shortcuts});
    const deck=repository.create({kind:'folder',title:'Learning quota'}).node;await service.hierarchyChanged();
    const card=repository.create({kind:'cloze',parentId:deck.id,title:'Question'}).node;
    repository.save({id:card.id,revision:0,content:'Question',answer:'Answer'});
    service.register(card.id);service.setEnabled(card.id,true);
    const raw=JSON.parse(repository.query('SELECT state FROM review_cards WHERE node_id=?').get(card.id).state);
    const state={...raw,state:1,reps:1,stability:1,difficulty:5,learningStep:1,
      dueAt:new Date(due).toISOString(),lastReviewAt:new Date(now-60000).toISOString()};
    repository.query('UPDATE review_cards SET state=?,stage=1,due_at=?,day_learning=1 WHERE node_id=?')
      .run(JSON.stringify({...state,dayLearning:1}),due,card.id);
    service.invalidate();
    assert.equal(service.startDeck(deck.id,'cards').item,null,'interday learners cannot bypass review limits through learn ahead');
    repository.query('UPDATE review_cards SET state=?,day_learning=0 WHERE node_id=?')
      .run(JSON.stringify({...state,dayLearning:0}),card.id);
    service.invalidate();
    const snapshot=service.startDeck(deck.id,'cards');
    assert.equal(snapshot.item.id,card.id);
    assert.equal(service.refresh().item.id,card.id,'persisted same-day learning remains eligible across a UTC cutoff');
  }finally{
    repository.close();
    rmSync(directory,{recursive:true,force:true});
  }
});

test('legacy cards share calendar intervals across information, statistics, prerequisites, reschedule and reset undo',async()=>{
  const oldTimezone=process.env.TZ;
  process.env.TZ='America/New_York';
  const directory=mkdtempSync(join(tmpdir(),'kasaneri-legacy-interval-')),repository=new Repository(directory);
  let now=Date.parse('2026-03-08T12:00:00-04:00');
  try{
    const service=await StudyService.create(repository,()=>now),config=service.config();
    await service.saveConfig({settings:{...config.settings,dayStartHour:4,loadBalance:false,reviewFuzz:false},shortcuts:config.shortcuts});
    const deck=repository.create({kind:'folder',title:'Legacy source'}).node;
    const parentDeck=repository.create({kind:'folder',title:'Dependent'}).node;
    await service.hierarchyChanged();
    const source=repository.create({kind:'cloze',parentId:deck.id,title:'Legacy'}).node;
    repository.save({id:source.id,revision:0,content:'Question',answer:'Answer'});
    const parent=repository.create({kind:'cloze',parentId:parentDeck.id,title:'Dependent',content:'Content',answer:'Answer'}).node;
    service.register(source.id);service.register(parent.id);service.setEnabled(source.id,true);service.setEnabled(parent.id,true);
    const raw=JSON.parse(repository.query('SELECT state FROM review_cards WHERE node_id=?').get(source.id).state);
    const due=Date.parse('2026-03-08T04:00:00-04:00');
    const state={...raw,state:2,stability:10,difficulty:5,reps:5,scheduledDays:1,
      lastReviewAt:'2026-03-04T12:00:00-05:00',dueAt:new Date(due).toISOString()};
    delete state.finalIntervalDays;delete state.dayLearning;
    const serialized=JSON.stringify(state);
    repository.query('UPDATE review_cards SET state=?,stage=2,due_at=? WHERE node_id=?').run(serialized,due,source.id);
    require('./seed-review-history.cjs')(repository,source.id,state);
    service.setPrerequisite({id:parent.id,prerequisiteId:source.id,mode:'require'});
    assert.equal(service.cardInfo({id:source.id}).intervalDays,4);
    const statistics=service.statistics({folderId:deck.id});
    assert.equal(statistics.intervalBuckets.find(row=>row.label==='3–7 天').count,1);
    assert.equal(service.startDeck(parentDeck.id,'cards').item.id,parent.id);
    assert.equal(repository.query('SELECT state FROM review_cards WHERE node_id=?').get(source.id).state,serialized,'reading old data must preserve history snapshots');
    now+=20*86400000;service.invalidate();
    assert.equal(service.cardInfo({id:source.id}).intervalDays,4,'overdue time does not increase the scheduled interval');
    const queueDue=Date.parse('2026-03-07T04:00:00-05:00');
    repository.query('UPDATE review_cards SET due_at=? WHERE node_id=?').run(queueDue,source.id);
    service.invalidate();
    assert.equal(service.cardInfo({id:source.id}).intervalDays,4,'queue-only date changes preserve the legacy memory interval');
    assert.equal(service.startDeck(parentDeck.id,'cards').item?.id,parent.id);
    repository.query('UPDATE review_cards SET due_at=? WHERE node_id=?').run(due,source.id);
    const settings=service.config();
    await service.saveConfig({settings:{...settings.settings,desiredRetention:.99,rescheduleOnChange:true},shortcuts:settings.shortcuts});
    assert.ok(service.cardInfo({id:source.id}).intervalDays<4);
    assert.equal(service.startDeck(parentDeck.id,'cards').item,null);
    await service.saveConfig({settings:{...settings.settings,desiredRetention:.8,rescheduleOnChange:true},shortcuts:settings.shortcuts});
    assert.ok(service.cardInfo({id:source.id}).intervalDays>=4);
    const rescheduled=repository.query('SELECT state,due_at FROM review_cards WHERE node_id=?').get(source.id);
    assert.equal(JSON.parse(rescheduled.state).scheduledDays,state.scheduledDays);
    assert.equal(Date.parse(JSON.parse(rescheduled.state).dueAt),rescheduled.due_at);
    assert.equal(service.startDeck(parentDeck.id,'cards').item.id,parent.id);
    const change=service.resetMemory(source.id);
    assert.equal(service.startDeck(parentDeck.id,'cards').item,null);
    service.restoreEnabledBatch([change],true);
    assert.deepEqual(repository.query('SELECT state,due_at FROM review_cards WHERE node_id=?').get(source.id),rescheduled);
    assert.equal(service.startDeck(parentDeck.id,'cards').item.id,parent.id);
  }finally{
    repository.close();
    rmSync(directory,{recursive:true,force:true});
    if(oldTimezone===undefined)delete process.env.TZ;else process.env.TZ=oldTimezone;
  }
});

test('rescheduling uses calendar days near cutoff across both DST transitions',async()=>{
 const oldTimezone=process.env.TZ;process.env.TZ='America/New_York';
 const directory=mkdtempSync(join(tmpdir(),'kasaneri-reschedule-cutoff-')),repository=new Repository(directory);
 try{
  const now=Date.parse('2026-12-01T12:00:00Z'),service=await StudyService.create(repository,()=>now),cfg=service.config();
  await service.saveConfig({settings:{...cfg.settings,dayStartHour:4},shortcuts:cfg.shortcuts});
  const deck=repository.create({kind:'folder',title:'Reschedule'}).node;await service.hierarchyChanged();
  for(const [midday,late] of [['2026-03-06T12:00:00Z','2026-03-07T03:30:00Z'],['2026-10-30T12:00:00Z','2026-10-31T03:30:00Z']]){
   const cards=[];
   for(const last of [midday,late]){
    const card=repository.create({kind:'cloze',parentId:deck.id,title:last}).node;
    repository.save({id:card.id,revision:0,content:'Question',answer:'Answer'});service.register(card.id);service.setEnabled(card.id,true);
    const raw=JSON.parse(repository.query('SELECT state FROM review_cards WHERE node_id=?').get(card.id).state);
    const state={...raw,state:2,stability:10,difficulty:5,reps:3,lastReviewAt:last,dueAt:new Date(now).toISOString()};
    require('./seed-review-history.cjs')(repository,card.id,state);
    repository.query('UPDATE review_cards SET state=?,stage=2,due_at=? WHERE node_id=?').run(JSON.stringify(state),now,card.id);cards.push(card);
   }
   service.rescheduleCards(deck.id);
   const rows=cards.map(card=>repository.query('SELECT state,due_at FROM review_cards WHERE node_id=?').get(card.id));
   assert.equal(rows[0].due_at,rows[1].due_at,'same learning day and memory must yield the same due day');
   assert.equal(JSON.parse(rows[0].state).finalIntervalDays,JSON.parse(rows[1].state).finalIntervalDays);
   assert.equal(service.rescheduleCards(deck.id),0);
  }
 }finally{repository.close();rmSync(directory,{recursive:true,force:true});if(oldTimezone===undefined)delete process.env.TZ;else process.env.TZ=oldTimezone;}
});

test('fuzzed intervals cross the memory threshold in either direction and survive reopening',async()=>{
  const oldTimezone=process.env.TZ;process.env.TZ='America/New_York';
  const directory=mkdtempSync(join(tmpdir(),'kasaneri-final-interval-'));
  let repository=new Repository(directory),now=Date.parse('2026-03-07T03:59:00Z');
  try{
    const deck=repository.create({kind:'folder',title:'Reviews'}).node;
    const firstParentDeck=repository.create({kind:'folder',title:'Four-day dependency'}).node;
    const secondParentDeck=repository.create({kind:'folder',title:'Three-day dependency'}).node;
    const firstParent=repository.create({kind:'cloze',parentId:firstParentDeck.id,content:'A',answer:'Ans'}).node;
    const secondParent=repository.create({kind:'cloze',parentId:secondParentDeck.id,content:'B',answer:'Ans'}).node;
    const first='fuzz-f',second='fuzz-b';
    repository.importData([first,second].map((id,position)=>({id,parentId:deck.id,sourceId:null,kind:'cloze',
      title:id,content:'Question',answer:'Answer',anchor:null,position})),'fixed fuzz seeds');
    let service=await StudyService.create(repository,()=>now);
    const config=service.config(),scheduler=await DefaultScheduler({version:'FSRS-6'});
    const weights=[...scheduler.model.config.weights];weights[2]=3.2;weights[3]=4.2;
    const settings={...config.settings,fsrsVersion:'FSRS-6',fsrsWeights:weights,enableShortTerm:false,
      dayStartHour:4,loadBalance:false,reviewFuzz:true,prerequisiteReviewDays:4};
    await service.saveConfig({settings,shortcuts:config.shortcuts});
    service.setEnabled(first,true);service.setEnabled(second,true);
    service.setEnabled(firstParent.id,true);service.setEnabled(secondParent.id,true);
    service.setPrerequisite({id:firstParent.id,prerequisiteId:first,mode:'require'});
    service.setPrerequisite({id:secondParent.id,prerequisiteId:second,mode:'require'});
    assert.equal(service.startDeck(firstParentDeck.id,'cards').item,null);
    const row=id=>repository.query('SELECT state,due_at FROM review_cards WHERE node_id=?').get(id);
    const before=row(first);
    const grade=(id,rating,raw,final)=>{
      service.startDeck(deck.id,'cards');
      const snapshot=service.focus(id),preview=snapshot.item.preview.find(entry=>entry.rating===rating);
      assert.equal(preview.days,final);
      assert.equal(preview.dueAt,Date.parse('2026-03-10T04:00:00Z'));
      const {token,revision}=snapshot.item;
      service.grade({sessionId:snapshot.sessionId,token,revision,rating});
      const stored=row(id),state=JSON.parse(stored.state);
      assert.equal(state.scheduledDays,raw);
      assert.equal(state.finalIntervalDays,final);
      assert.equal(stored.due_at,preview.dueAt);
      assert.equal(Date.parse(state.dueAt),preview.dueAt);
      return token;
    };
    const firstToken=grade(first,3,3,4);
    now=Date.parse('2026-03-07T04:01:00Z');
    const secondToken=grade(second,4,4,3);
    const load=Array.from(service.scheduling.counts(now).counts.values());
    assert.equal(load.reduce((sum,days)=>sum+(days.get(3)||0),0),2,'spring DST must not move cards into the preceding load bucket');
    await service.saveConfig({settings:{...settings,dayStartHour:6},shortcuts:config.shortcuts});
    repository.close();
    repository=new Repository(directory);
    service=await StudyService.create(repository,()=>now);
    assert.equal(service.config().settings.dayStartHour,6);
    assert.equal(service.cardInfo({id:first}).intervalDays,4);
    assert.equal(service.cardInfo({id:second}).intervalDays,3);
    assert.equal(service.startDeck(firstParentDeck.id,'cards').item?.id,firstParent.id);
    assert.equal(service.startDeck(secondParentDeck.id,'cards').item,null);
    service.undo(firstToken);
    assert.deepEqual(row(first),before);
    assert.equal(service.startDeck(firstParentDeck.id,'cards').item,null);
    assert.equal(JSON.parse(row(second).state).finalIntervalDays,3);
    const previous=row(second),current=service.config();
    await service.saveConfig({settings:{...current.settings,desiredRetention:.99,rescheduleOnChange:true},shortcuts:current.shortcuts});
    const rescheduled=row(second);
    assert.notEqual(rescheduled.due_at,previous.due_at);
    assert.equal(JSON.parse(rescheduled.state).scheduledDays,4);
    assert.throws(()=>service.undo(secondToken),/又修改了排程/);
    assert.deepEqual(row(second),rescheduled);
  }finally{
    repository.close();
    rmSync(directory,{recursive:true,force:true});
    if(oldTimezone===undefined)delete process.env.TZ;else process.env.TZ=oldTimezone;
  }
});

test('学习日按本地切点，保留期按实时时长，半小时时区正确区分日切首秒',t=>{
 const {dayStartMs,offsetStudyDayStart,studyDayInterval,studyDayIndex,createStudyDayLocator,retained}=require('../dist/storage-test.cjs');
 const original=process.env.TZ;
 t.after(()=>{if(original===undefined)delete process.env.TZ;else process.env.TZ=original});
 process.env.TZ='America/New_York';
 for(const [month,date,hours] of [[2,8,24],[10,1,24]]){
   const start=Date.UTC(2026,month,date-1,4), end=offsetStudyDayStart(start,4,1);
   assert.equal(end-start,hours*3600000);
   assert.equal(studyDayInterval(start,end,4),1);
   assert.equal(studyDayIndex(start,4),studyDayIndex(end-1,4));
   assert.equal(studyDayIndex(end,4)-studyDayIndex(start,4),1);
   const rows=[{at:start,paused:0,reason:'daily'}];
   assert.equal(retained(rows,end,{start:4,days:1,count:3}).length,1);
 }
 for(const tz of ['Asia/Kolkata','Asia/Kathmandu','Asia/Shanghai']){
   process.env.TZ=tz;
   const midnight=Date.UTC(2026,4,2,0),cut=midnight+6*3600000;
   assert.equal(dayStartMs(midnight,6),dayStartMs(midnight-1,6));
   assert.equal(studyDayIndex(cut,6)-studyDayIndex(cut-1,6),1);
   const bucket=createStudyDayLocator(cut,6).getBucket(cut/900000);
   assert.equal(bucket.prevSecondDayOffset,-1);
   assert.equal(bucket.dayOffset,0);
 }
});


test('UTC 日切不随宿主变化，界面换算保留半小时和四十五分钟偏移', () => {
  const { dayStartMs, offsetStudyDayStart } = require('../dist/storage-test.cjs');
  const { buildSync } = require('esbuild');
  const module = {exports:{}};
  const bundle = buildSync({entryPoints:['src/core/day-cutoff.ts'],format:'cjs',write:false});
  new Function('module', bundle.outputFiles[0].text)(module);
  const {cutoffOptions} = module.exports;
  const original = process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  try {
    for (const [zone,label] of [['Asia/Shanghai','12:00'],['Asia/Kolkata','09:30'],['Asia/Kathmandu','09:45']]) {
      process.env.TZ=zone;
      const options=cutoffOptions();
      assert.equal(options.length,24);
      assert.equal(new Map(options).get('4'),label);
      assert.equal(options.find(([,text])=>text===label)[0],'4');
      for (const hour of [0,4,23]) {
        const cut=Date.UTC(2026,2,8,hour);
        assert.equal(dayStartMs(cut-1,hour),cut-86400000);
        assert.equal(dayStartMs(cut,hour),cut);
        assert.equal(offsetStudyDayStart(cut,hour,1),cut+86400000);
      }
    }
  } finally {process.env.TZ=original;}
});
