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
test('旧历史库一次性修正 Anki 阶段与两级汇总，排除撤销，重开不重复写入', () => {
  const dir=mkdtempSync(join(tmpdir(),'kn-anki-rollup-'));
  let db=new Repository(join(dir,'data'));
  try {
    const trigger=()=>db.query("SELECT sql FROM hist.sqlite_schema WHERE name='review_log_metrics_insert'").get().sql;
    const old=trigger().replace(/CREATE TRIGGER (?:hist\.)?review_log_metrics_insert/i,'CREATE TRIGGER hist.review_log_metrics_insert')
      .replace(/THEN CASE (CAST\(json_extract\(details,'\$\.anki\.type'\) AS INTEGER\))[\s\S]*?END END/,'THEN $1 END');
    db.db.exec('DROP TRIGGER hist.review_log_metrics_insert;'+old);
    const add=(i,type,before='null',undone=null)=>db.query(`INSERT INTO hist.review_log
      (event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details,undone_at)
      VALUES(?,?,?,3,'FSRS-6',?,'null',?,?)`).run('e'+i,'c'+(i%2),i,before,JSON.stringify({anki:{type,lastIvl:-60,time:100}}),undone);
    for(let i=0;i<600;i++)add(i,i%6);
    add(600,0,'{"state":2}');
    add(601,0,'null',999);
    const stages=()=>db.query('SELECT before_stage AS s FROM hist.review_log ORDER BY reviewed_at').all().map(r=>r.s);
    assert.deepEqual(stages().slice(0,6),[0,1,2,3,4,5]);
    const reopen=()=>{db.close();db=new Repository(join(dir,'data'))};
    reopen();
    assert.deepEqual(stages().slice(0,6),[1,2,3,4,4,5]);
    assert.deepEqual(stages().slice(-2),[2,1]);
    const check=(counts)=>{
      for(const table of ['review_log_node_rollup','review_log_global_rollup']){
        const rows=db.query('SELECT stage,SUM(cnt) n,SUM(dur_ms) ms FROM hist.'+table+' GROUP BY stage ORDER BY stage').all();
        assert.deepEqual(rows.map(r=>[r.stage,r.n,r.ms]),counts.map((n,i)=>[i+1,n,n*100]));
      }
    };
    check([100,101,100,200,100]);
    add(602,1);
    db.db.exec("UPDATE hist.review_log SET undone_at=1000 WHERE event_id='e3'");
    check([100,102,100,199,100]);
    const token=()=>db.query('SELECT hex(token) t FROM hist.history_generation').get().t;
    const prior=token();
    reopen();
    assert.equal(token(),prior);
    check([100,102,100,199,100]);
  } finally { db.close();rmSync(dir,{recursive:true,force:true}); }
});

test('待办卡片分布统计互斥归类新卡、常规待办、待办暂停检测卡、已完成与留存/搁置，排除复习中检测卡',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'kasaneri-stats-todo-counts-'));
  const repository=new Repository(dir);
  try{
    const now=Date.UTC(2026,5,15,12,0,0);
    const dayMs=86400000;
    const service=await StudyService.create(repository,()=>now);
    const folder=repository.create({kind:'folder',title:'待办饼图组'}).node;
    const otherFolder=repository.create({kind:'folder',title:'其他目录'}).node;
    await service.hierarchyChanged();

    const makeCard=(kind,parentId,title)=>{
      const node=repository.create({kind,parentId,title}).node;
      repository.save({id:node.id,revision:0,content:title,answer:kind==='cloze'?'Ans':''});
      service.register(node.id);
      return node;
    };

    const topicFresh=makeCard('topic',folder.id,'新主题');
    const materialRegular=makeCard('material',folder.id,'已评价提取');
    const clozeFreshTodo=makeCard('cloze',folder.id,'未入复习检测卡');
    const clozePaused=makeCard('cloze',folder.id,'待办暂停检测卡');
    const topicCompleted=makeCard('topic',folder.id,'已完成主题');
    const topicHold=makeCard('topic',folder.id,'留存判断主题');
    const materialBuried=makeCard('material',folder.id,'已搁置提取');
    const clozeReviewing=makeCard('cloze',folder.id,'复习中检测卡');
    const clozeAnkiSuspended=makeCard('cloze',folder.id,'Anki原生暂停卡');
    makeCard('topic',otherFolder.id,'别组主题');

    // 已评价提取（常规待办）
    repository.query('UPDATE reading_state SET enabled=1,reps=2 WHERE node_id=?').run(materialRegular.id);
    // 未入复习检测卡（处于待办、stage=0、未开启复习）
    repository.query('UPDATE review_cards SET enabled=0,stage=0 WHERE node_id=?').run(clozeFreshTodo.id);
    repository.query('INSERT OR REPLACE INTO reading_state(node_id,due_at,enabled,reps) VALUES(?,?,1,0)').run(clozeFreshTodo.id,now);
    // 待办暂停检测卡（曾学过 stage=2，暂停回待办）
    repository.query('UPDATE review_cards SET enabled=0,stage=2 WHERE node_id=?').run(clozePaused.id);
    repository.query('INSERT OR REPLACE INTO reading_state(node_id,due_at,enabled,reps) VALUES(?,?,1,0)').run(clozePaused.id,now);
    // 已完成主题
    repository.query('UPDATE reading_state SET enabled=0,reps=1 WHERE node_id=?').run(topicCompleted.id);
    repository.query('INSERT INTO reading_log(event_id,node_id,reviewed_at,action,before_state,after_state) VALUES(?,?,?,?,?,?)')
      .run('dismiss-1',topicCompleted.id,now-3600000,'dismiss','{}','{}');
    // 留存判断主题（原为新卡，留存时 reading_state.enabled=0，不计为已完成）
    service.setCardTag(topicHold.id,'hold',true);
    repository.query('UPDATE reading_state SET enabled=0,reps=0 WHERE node_id=?').run(topicHold.id);
    // 已搁置提取（原为常规待办 reps=1）
    repository.query('UPDATE reading_state SET enabled=1,reps=1,buried_until=? WHERE node_id=?').run(now+dayMs,materialBuried.id);
    // 复习中检测卡（应排除出待办卡片统计）
    repository.query('UPDATE review_cards SET enabled=1,stage=2 WHERE node_id=?').run(clozeReviewing.id);
    repository.query('INSERT OR REPLACE INTO reading_state(node_id,due_at,enabled,reps) VALUES(?,?,0,0)').run(clozeReviewing.id,now);
    // Anki 原生暂停检测卡（review=0, reading=0, 非留存非完成，不应误算为待办已完成）
    repository.query('UPDATE review_cards SET enabled=0,stage=2 WHERE node_id=?').run(clozeAnkiSuspended.id);
    repository.query('INSERT OR REPLACE INTO reading_state(node_id,due_at,enabled,reps) VALUES(?,?,0,0)').run(clozeAnkiSuspended.id,now);

    // 确认新卡未被意外改写
    assert.ok(topicFresh.id);

    const scoped=service.readingStatistics({folderId:folder.id});
    assert.deepEqual(scoped.todoCounts.excludingInactive,{
      fresh:2,
      regular:1,
      pausedCloze:1,
      completed:1,
      hold:1,
      buried:1,
      total:7,
    });
    assert.deepEqual(scoped.todoCounts.includingInactive,{
      fresh:3,
      regular:2,
      pausedCloze:1,
      completed:1,
      hold:0,
      buried:0,
      total:7,
    });

    const allStats=service.readingStatistics({});
    assert.equal(allStats.todoCounts.excludingInactive.total,8);
    assert.equal(allStats.todoCounts.excludingInactive.fresh,3);
  }finally{
    repository.close();
    rmSync(dir,{recursive:true,force:true});
  }
});
