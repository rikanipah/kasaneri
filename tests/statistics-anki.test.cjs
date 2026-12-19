const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,rmSync}=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {Repository,StudyService}=require('../dist/storage-test.cjs');

test('Anki-aligned statistics compute today, backlog forecast, calendar, counts, retention, hourly, buttons, and retrievability',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'kasaneri-stats-anki-'));
  const repository=new Repository(dir);
  try{
    const now=Date.UTC(2026,5,15,12,0,0);
    const dayMs=86400000;
    const service=await StudyService.create(repository,()=>now);
    const folder=repository.create({kind:'folder',title:'统计测试'}).node;
    await service.hierarchyChanged();

    const mkCloze=(title,tag)=>{
      const node=repository.create({kind:'cloze',parentId:folder.id,title}).node;
      repository.save({id:node.id,revision:0,content:title,answer:'Ans'});
      service.register(node.id);
      if(tag)service.setCardTag(node.id,tag,true);
      return node;
    };

    const matureCard=mkCloze('MatureCard','focus');
    const youngOverdue=mkCloze('YoungOverdue','focus');
    const buriedCard=mkCloze('BuriedCard');
    const suspendedCard=mkCloze('SuspendedCard');
    const freshCard=mkCloze('FreshCard');

    const updateCard=(id,fields)=>{
      const existing=repository.query('SELECT state FROM review_cards WHERE node_id=?').get(id);
      const state={...JSON.parse(existing.state),...fields.state};
      repository.query(`UPDATE review_cards SET enabled=?,stage=?,due_at=?,buried_until=?,scheduled_days=?,
        stability=?,difficulty=?,last_review_at=?,state=? WHERE node_id=?`).run(
        fields.enabled??1,fields.stage??2,fields.dueAt??now,fields.buriedUntil??0,
        fields.scheduledDays??10,fields.stability??10,fields.difficulty??5,
        fields.lastReviewAt??(now-5*dayMs),JSON.stringify(state),id,
      );
    };

    updateCard(matureCard.id,{
      stage:2,dueAt:now+3*dayMs,scheduledDays:30,stability:30,difficulty:2.8,
      lastReviewAt:now-27*dayMs,
      state:{state:2,scheduledDays:30,finalIntervalDays:30,stability:30,difficulty:2.8,lastReviewAt:new Date(now-27*dayMs).toISOString()},
    });
    updateCard(youngOverdue.id,{
      stage:2,dueAt:now-5*dayMs,scheduledDays:5,stability:6,difficulty:7.3,
      lastReviewAt:now-10*dayMs,
      state:{state:2,scheduledDays:5,finalIntervalDays:5,stability:6,difficulty:7.3,lastReviewAt:new Date(now-10*dayMs).toISOString()},
    });
    updateCard(buriedCard.id,{
      stage:2,dueAt:now,buriedUntil:now+dayMs,scheduledDays:10,stability:10,difficulty:5,
      lastReviewAt:now-10*dayMs,
      state:{state:2,scheduledDays:10,finalIntervalDays:10,stability:10,difficulty:5,lastReviewAt:new Date(now-10*dayMs).toISOString()},
    });
    updateCard(suspendedCard.id,{
      enabled:0,stage:1,dueAt:now+dayMs,scheduledDays:1,stability:1,difficulty:5,
      lastReviewAt:now-dayMs,
      state:{state:1,scheduledDays:1,finalIntervalDays:1,stability:1,difficulty:5,lastReviewAt:new Date(now-dayMs).toISOString()},
    });
    service.setEnabled(freshCard.id,true);

    const addLog=(id,nodeId,at,rating,beforeStage,lastIvl,durationMs)=>{
      repository.query(`INSERT INTO review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details)
        VALUES(?,?,?,?,?,?,?,?)`).run(
        id,nodeId,at,rating,'ts-fsrs/6.0.0:FSRS-7',
        JSON.stringify({state:beforeStage,finalIntervalDays:lastIvl,scheduledDays:lastIvl}),
        JSON.stringify({state:2,finalIntervalDays:lastIvl+1}),
        JSON.stringify({durationMs}),
      );
    };

    addLog('ev-1',matureCard.id,now-3600000,3,2,30,4500);
    addLog('ev-2',youngOverdue.id,now-1800000,1,2,5,3500);
    addLog('ev-3',youngOverdue.id,now-dayMs,3,2,5,2000);
    addLog('ev-4',freshCard.id,now-10*dayMs,4,1,0,1500);

    const stats=service.statistics({folderId:folder.id,span:'all'});

    assert.equal(stats.todayDetail.answerCount,2);
    assert.equal(stats.todayDetail.answerMillis,8000);
    assert.equal(stats.todayDetail.correctCount,1);
    assert.equal(stats.todayDetail.matureCount,1);
    assert.equal(stats.todayDetail.matureCorrect,1);
    assert.equal(stats.todayDetail.reviewCount,2);

    assert.equal(stats.futureDue.haveBacklog,true);
    assert.equal(stats.futureDue.days['-5'],1);
    assert.equal(stats.futureDue.days['3'],1);
    assert.equal(stats.futureDue.days['0']??0,0);

    assert.equal(stats.cardCounts.excludingInactive.newCards,1);
    assert.equal(stats.cardCounts.excludingInactive.young,1);
    assert.equal(stats.cardCounts.excludingInactive.mature,1);
    assert.equal(stats.cardCounts.excludingInactive.suspended,1);
    assert.equal(stats.cardCounts.excludingInactive.buried,1);
    assert.equal(stats.cardCounts.includingInactive.young,2);
    assert.equal(stats.cardCounts.includingInactive.learn,1);

    assert.equal(stats.intervals.total,3);
    assert.equal(stats.stability.total,4);
    assert.equal(stats.difficulty.total,4);
    assert.ok(stats.retrievability.total>=3);
    assert.ok(stats.retrievability.average>0&&stats.retrievability.average<=100);

    assert.equal(stats.trueRetention.today.maturePassed,1);
    assert.equal(stats.trueRetention.today.youngFailed,1);
    assert.equal(stats.trueRetention.yesterday.youngPassed,1);
    assert.equal(stats.trueRetention.allTime.maturePassed,1);
    assert.equal(stats.trueRetention.allTime.youngPassed,1);
    assert.equal(stats.trueRetention.allTime.youngFailed,1);

    assert.equal(stats.answerButtons.allTime.mature[2],1);
    assert.equal(stats.answerButtons.allTime.young[0],1);
    assert.equal(stats.answerButtons.allTime.young[2],1);
    assert.equal(stats.answerButtons.allTime.learning[3],1);

    const totalCal=Object.values(stats.calendar).reduce((s,n)=>s+n,0);
    assert.equal(totalCal,4);

    const filtered=service.statistics({
      folderId:folder.id,
      filter:{where:"EXISTS(SELECT 1 FROM node_tags t WHERE t.node_id=n.id AND t.tag=?)",args:['focus']},
    });
    assert.equal(filtered.cardCounts.excludingInactive.total,2);
    assert.equal(filtered.todayDetail.answerCount,2);

    const topic=repository.create({kind:'topic',parentId:folder.id,title:'阅读主题'}).node;
    repository.save({id:topic.id,revision:0,content:'Reading content',answer:''});
    service.register(topic.id);
    repository.query(`INSERT INTO reading_log(event_id,node_id,reviewed_at,action,before_state,after_state)
      VALUES(?,?,?,?,?,?)`).run('read-1',topic.id,now-60000,'read','{}','{}');
    const readingStats=service.readingStatistics({folderId:folder.id});
    assert.equal(readingStats.todayDetail.actionCount,1);
    assert.equal(readingStats.todayDetail.readCount,1);
    assert.equal(Object.values(readingStats.calendar).reduce((s,n)=>s+n,0),1);
    assert.ok(Array.isArray(readingStats.folders)&&readingStats.folders.length>=1);

    // 用真实连接验证报表计算。索引刷新和过期状态维护已在上面的正常调用完成。
    const changes=()=>repository.query('SELECT total_changes() AS n').get().n;
    const before=changes();
    repository.db.exec('PRAGMA query_only=ON');
    try{
      assert.equal(service.statistics({folderId:folder.id,span:'all'}).todayDetail.answerCount,stats.todayDetail.answerCount);
      assert.equal(service.readingStatistics({folderId:folder.id}).todayDetail.readCount,1);
      assert.equal(service.cardInfo({id:freshCard.id}).id,freshCard.id);
      assert.equal(changes(),before);
      assert.equal(repository.query('PRAGMA query_only').get().query_only,1);
    }finally{
      repository.db.exec('PRAGMA query_only=OFF');
    }
  }finally{
    repository.close();
    rmSync(dir,{recursive:true,force:true});
  }
});
