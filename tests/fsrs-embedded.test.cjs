const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {DefaultScheduler}=require('ts-fsrs');
const {migrateFSRS6Parameters}=require('ts-fsrs/models/fsrs-6');
const {Repository,StudyService,wrapFsrs6Scheduler}=require('../dist/storage-test.cjs');
const f32=Math.fround;
const quantizeFsrs6=(v,n,lo,hi)=>Math.min(hi,Math.max(lo,f32(Math.round(f32(f32(v)*n))/n)));

function compareScheduler(version,enableShortTerm,customWeights=false){
  return async()=>{
      const directory=mkdtempSync(join(tmpdir(),'kasaneri-fsrs-'));
      const repository=new Repository(directory);
      let now=new Date(Date.UTC(2026,9,12,12)).getTime();
      try{
        const service=await StudyService.create(repository,()=>now);
        const config=service.config();
        let weights=[];
        if(customWeights){
          const defaults=await DefaultScheduler({version});
          weights=[...defaults.model.config.weights];
          weights[0]*=1.2;weights[2]*=1.1;
        }
        const settings={...config.settings,fsrsVersion:version,fsrsWeights:weights,
          enableShortTerm,learningSteps:['1m','10m'],relearningSteps:['10m'],
          learningStepFuzz:true,reviewFuzz:true,loadBalance:true,
          desiredRetention:.9,leechThreshold:0,dayStartHour:4};
        await service.saveConfig({settings,shortcuts:config.shortcuts});
        const deck=repository.create({kind:'folder',title:'FSRS regression'}).node;
        await service.hierarchyChanged();
        const node=repository.create({kind:'cloze',parentId:deck.id,title:'Question'}).node;
        repository.save({id:node.id,revision:0,content:'Question',answer:'Answer'});
        service.register(node.id);
        service.setEnabled(node.id,true);
        const rawScheduler=await DefaultScheduler({
          version,desiredRetention:settings.desiredRetention,enableShortTerm,
          ...(customWeights?{weights:version==='FSRS-6'?migrateFSRS6Parameters(weights):weights}:{}),
          learningSteps:enableShortTerm?settings.learningSteps:[],
          relearningSteps:enableShortTerm?settings.relearningSteps:[],
          maximumInterval:settings.maximumInterval,enableFuzz:false,allowModelOverride:false,
        });
        const scheduler=version==='FSRS-6'?wrapFsrs6Scheduler(rawScheduler,undefined,settings.dayStartHour):rawScheduler;
        const read=()=>repository.query('SELECT state,due_at,stage FROM review_cards WHERE node_id=?').get(node.id);
        for(const rating of [1,2,3,3,4,2,1,3,4,1,2,4]){
          const before=JSON.parse(read().state);
          const card={...before,dueAt:new Date(before.dueAt),
            lastReviewAt:before.lastReviewAt?new Date(before.lastReviewAt):null};
          const expected=scheduler.review({card,grade:rating,now:new Date(now)}).card;
          const snapshot=service.startDeck(deck.id,'cards');
          assert.equal(snapshot.item?.id,node.id,'scheduled card must be eligible');
          service.grade({sessionId:snapshot.sessionId,token:snapshot.item.token,
            revision:snapshot.item.revision,rating});
          const row=read(),actual=JSON.parse(row.state);
          const keys=['stability','difficulty','reps','lapses','learningStep','state','lastReviewAt'];
          if(version==='FSRS-7')keys.push('stabilityFast');
          for(const key of keys){
            let value=key==='lastReviewAt'?expected[key].toISOString():expected[key];
            if(version==='FSRS-6'&&key==='stability')value=quantizeFsrs6(value,10000,f32(0.001),36500);
            if(version==='FSRS-6'&&key==='difficulty')value=quantizeFsrs6(value,1000,1,10);
            assert.equal(actual[key],value,'rating '+rating+', '+key);
          }
          assert.equal(actual.scheduledDays,expected.scheduledDays,'preserve the model interval');
          assert.ok(Number.isFinite(actual.finalIntervalDays));
          if(actual.state===2){
            const due=new Date(row.due_at),start=new Date(now);
            start.setUTCHours(settings.dayStartHour,0,0,0);
            if(start.getTime()>now)start.setUTCDate(start.getUTCDate()-1);
            const days=(Date.UTC(due.getUTCFullYear(),due.getUTCMonth(),due.getUTCDate())-
              Date.UTC(start.getUTCFullYear(),start.getUTCMonth(),start.getUTCDate()))/86400000;
            assert.equal(actual.finalIntervalDays,days,'final interval follows calendar study days');
            assert.equal(due.getUTCHours(),settings.dayStartHour);
            assert.equal(due.getUTCMinutes(),0);
            assert.ok(Number.isInteger(actual.finalIntervalDays));
          }
          assert.ok([0,1].includes(actual.dayLearning));
          assert.equal(repository.query('SELECT day_learning FROM review_cards WHERE node_id=?').get(node.id).day_learning,actual.dayLearning);
          assert.equal(row.stage,expected.state);
          assert.equal(row.due_at,Date.parse(actual.dueAt),'JSON and SQL due dates must agree');
          assert.ok(row.due_at>now,'every rating schedules a future review');
          now=Math.max(now+60000,row.due_at+1000);
        }
        assert.equal(repository.query('SELECT count(*) AS n FROM review_log WHERE node_id=? AND undone_at IS NULL').get(node.id).n,12);
      }finally{
        repository.close();
        rmSync(directory,{recursive:true,force:true});
      }
  };
}

test('FSRS-6 memory state matches the installed scheduler, short term false',compareScheduler('FSRS-6',false));
test('FSRS-6 memory state matches the installed scheduler, short term true',compareScheduler('FSRS-6',true));
test('FSRS-7 memory state matches the installed scheduler, short term false',compareScheduler('FSRS-7',false));
test('FSRS-7 memory state matches the installed scheduler, short term true',compareScheduler('FSRS-7',true));

test('custom FSRS-6 weights match the installed scheduler',compareScheduler('FSRS-6',true,true));
test('custom FSRS-7 weights match the installed scheduler',compareScheduler('FSRS-7',true,true));

test('learned cards follow the selected model across FSRS-6 and FSRS-7 switches and undo',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'kasaneri-fsrs-switch-'));
  const repository=new Repository(directory);
  let now=new Date(Date.UTC(2026,11,1,12)).getTime();
  try{
    const service=await StudyService.create(repository,()=>now);
    const config=service.config();
    const deck=repository.create({kind:'folder',title:'Model switch'}).node;
    await service.hierarchyChanged();
    const node=repository.create({kind:'cloze',parentId:deck.id,title:'Question'}).node;
    repository.save({id:node.id,revision:0,content:'Question',answer:'Answer'});
    service.register(node.id);service.setEnabled(node.id,true);
    const read=()=>repository.query('SELECT state,due_at,stage,algorithm_version FROM review_cards WHERE node_id=?').get(node.id);
    for(const [version,rating] of [['FSRS-6',4],['FSRS-7',3],['FSRS-6',1]]){
      await service.saveConfig({settings:{...config.settings,fsrsVersion:version,fsrsWeights:[],
        enableShortTerm:false,learningSteps:[],relearningSteps:[],
        rescheduleOnChange:false,leechThreshold:0},shortcuts:config.shortcuts});
      const before=read(),raw=JSON.parse(before.state);
      const rawReference=await DefaultScheduler({version,desiredRetention:config.settings.desiredRetention,
        maximumInterval:config.settings.maximumInterval,enableShortTerm:false,enableFuzz:false,
        learningSteps:[],relearningSteps:[],allowModelOverride:false});
      const reference=version==='FSRS-6'?wrapFsrs6Scheduler(rawReference,undefined,config.settings.dayStartHour):rawReference;
      const card={...raw,stabilityFast:raw.stabilityFast??raw.stability,dueAt:new Date(raw.dueAt),
        lastReviewAt:raw.lastReviewAt?new Date(raw.lastReviewAt):null};
      const expected=reference.review({card,grade:rating,now:new Date(now)}).card;
      const snapshot=service.startDeck(deck.id,'cards');
      assert.equal(snapshot.item.id,node.id);
      service.grade({sessionId:snapshot.sessionId,token:snapshot.item.token,revision:snapshot.item.revision,rating});
      const actual=JSON.parse(read().state);
      for(const key of ['stability','difficulty','state','reps','lapses','scheduledDays']){
        let value=expected[key];
        if(version==='FSRS-6'&&key==='stability')value=quantizeFsrs6(value,10000,f32(0.001),36500);
        if(version==='FSRS-6'&&key==='difficulty')value=quantizeFsrs6(value,1000,1,10);
        assert.equal(actual[key],value,version+' '+key);
      }
      if(version==='FSRS-7')assert.equal(actual.stabilityFast,expected.stabilityFast);
      assert.equal(read().algorithm_version,'ts-fsrs/6.0.0:'+version);
      assert.equal(read().due_at,Date.parse(actual.dueAt));
      now=read().due_at+1000;
      if(rating===1){
        service.undo(snapshot.item.token);
        assert.deepEqual(read(),before,'undo restores the state and its original algorithm version');
      }
    }
  }finally{
    repository.close();
    rmSync(directory,{recursive:true,force:true});
  }
});
