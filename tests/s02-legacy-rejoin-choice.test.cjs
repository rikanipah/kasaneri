/** 旧协议再加入没有 pauseId。只允许在普通新卡 021 证据完整时明确采用对端。 */
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {join,resolve}=require('node:path'),{tmpdir}=require('node:os'),fs=require('node:fs');
const {Repository,openLibraryV48,StudyService,ContentJournal,applySyncOps,collectSyncIds,collectSyncOps,
  resolveSyncConflict,storedScheduleConflicts,applySyncDecisions,collectSyncDecisions,syncDecisionFor,
  isObsoleteConflict,replayPendingSyncOps}=require(resolve('dist/storage-test.cjs'));

async function pair(t){
  const root=fs.mkdtempSync(join(tmpdir(),'legacy-rejoin-')),peers=[];
  t.after(()=>{for(const p of peers)p.db.close();fs.rmSync(root,{recursive:true,force:true,maxRetries:3})});
  let now=Date.now()-30*86400000;
  const tick=()=>now+=1000;
  for(const name of ['a','b']){
    const path=join(root,name);
    const db=(await openLibraryV48(path,join(root,'backup'),now)).repository;
    const p={db,path};peers.push(p);
    p.study=await StudyService.create(db,()=>now);
  }
  const [a,b]=peers;
  const parentId=a.db.create({kind:'folder',title:'合成'}).node.id;
  await a.study.hierarchyChanged();
  const id=a.db.create({kind:'cloze',parentId,title:'新卡',content:'问',answer:'答'}).node.id;
  a.study.register(id);
  const journal=new ContentJournal(b.db);
  journal.receive(new ContentJournal(a.db).captureDirty());
  for(const {nodeId,result} of journal.applyPending()){
    assert.equal(result.status,'applied');b.study.register(nodeId);
  }
  await b.study.hierarchyChanged();
  const ops=p=>collectSyncOps(p.db,collectSyncIds(p.db,true)).filter(o=>o.nodeId===id);
  const restart=async()=>{
    for(const p of peers){
      p.db.close();p.db=new Repository(p.path);p.study=await StudyService.create(p.db,()=>now);
    }
  };
  const state=p=>({
    review:p.db.query('SELECT enabled,due_at,state,stage FROM review_cards WHERE node_id=?').get(id),
    reading:p.db.query('SELECT enabled,due_at,interval_ms,reps,last_read_at FROM reading_state WHERE node_id=?').get(id),
    origin:p.db.getSetting('todoOrigin:'+id),pending:p.db.getSetting('readingPendingGrade:'+id),
    priority:p.db.getNode(id).priority,
  });
  return {a,b,id,tick,ops,restart,state};
}

for(const mode of ['incoming','missing','broken','extra','wrong','clear','undone','archived','forged','foreign','multiple','rollback','null-reference']){
  test('旧版 021 手选 '+mode,async t=>{
    const {a,b,id,tick,ops,restart,state}=await pair(t);
    for(const enabled of [true,false,true]){tick();a.study.setEnabled(id,enabled)}
    const [first,pause,last]=ops(a);
    // 生成旧格式原件，确保后续从源库重发的也是同一份无引用版本。
    const details=JSON.parse(last.details);
    assert.equal(details.pauseId,pause.id);
    delete details.pauseId;
    if(mode==='null-reference')details.pauseId=null;
    if(mode==='wrong')details.pauseId=first.id;
    const rewrite=(p,event,meta)=>p.db.query(
      "UPDATE study_operations SET after_state=json_set(after_state,'$.details',?) WHERE event_id=?"
    ).run(JSON.stringify(meta),event.id);
    rewrite(a,last,details);
    const events=ops(a);
    assert.equal(events.length,3);
    const send=op=>applySyncOps(b.db,[op]);
    assert.equal(send(events[0]).applied,1);
    assert.equal(send(events[2]).conflicts.length,1);
    await restart();
    assert.equal(send(events[1]).applied,1);
    await restart();
    const [record]=storedScheduleConflicts(b.db);
    assert.ok(record&&!record.archived);
    assert.equal(record.detail.incoming.id,last.id);
    assert.equal(record.detail.local.action,'snapshot');
    assert.equal(ops(b).length,4);
    assert.equal(state(b).review.enabled,0);
    assert.equal(state(b).reading.enabled,1);
    assert.equal(state(b).origin.paused,true);
    const paused=state(b);
    for(const event of events)assert.equal(send(event).applied,0);
    replayPendingSyncOps(b.db);
    assert.deepEqual(state(b),paused);
    assert.deepEqual(collectSyncDecisions(b.db),[]);
    const choose=choice=>resolveSyncConflict(b.db,record.file,record.detail,choice);
    assert.throws(()=>choose('local'));
    assert.deepEqual(state(b),paused);
    if(mode==='foreign'){
      const decision={pair:[record.detail.local.id,last.id].sort(),operationId:last.id,at:tick(),round:0};
      const result=applySyncDecisions(b.db,[decision]);
      assert.equal(result.applied,0);
      assert.equal(result.errors.length,1);
      await restart();
      assert.deepEqual(state(b),paused);
      assert.deepEqual(collectSyncDecisions(b.db),[]);
      assert.deepEqual(storedScheduleConflicts(b.db),[record]);
      return;
    }
    if(mode==='multiple'){
      const file=record.file.replace(/_[a-f0-9]+[.]json$/, '_00000000000000000000.json');
      b.db.setSetting('syncConflictRecord:'+file,{...record,file});
    }
    if(mode==='rollback'){
      b.db.query("CREATE TEMP TRIGGER reject_choice BEFORE INSERT ON settings WHEN NEW.key GLOB 'syncDecision:*' BEGIN SELECT RAISE(ABORT,'decision failed'); END").run();
      assert.throws(()=>choose('incoming'),/decision failed/);
      await restart();
      assert.deepEqual(state(b),paused);
      assert.deepEqual(storedScheduleConflicts(b.db),[record]);
      assert.deepEqual(collectSyncDecisions(b.db),[]);
      assert.ok(!b.db.getSetting('syncResolution:'+record.file));
      assert.equal(choose('incoming').operationId,last.id);
      assert.deepEqual(state(b),state(a));
      return;
    }
    if(mode==='missing')b.db.query('DELETE FROM study_operations WHERE event_id=?').run(pause.id);
    if(mode==='broken')rewrite(b,events[2],{...details,groupId:'damaged'});
    if(mode==='extra'){tick();b.study.setPriority(id,9)}
    if(mode==='clear'){tick();b.study.clearMemoryHistory(id)}
    if(mode==='undone')b.db.query('UPDATE study_operations SET undone_at=? WHERE event_id=?').run(tick(),pause.id);
    if(mode==='archived')b.db.setSetting('syncConflictRecord:'+record.file,{...record,archived:true,reason:'test'});
    if(mode==='forged')record.detail.incoming.details=JSON.stringify({...details,groupId:'forged'});
    if(mode!=='incoming'){
      const before=state(b),records=storedScheduleConflicts(b.db),originals=ops(b);
      assert.throws(()=>choose('incoming'));
      await restart();
      assert.deepEqual(state(b),before);
      assert.deepEqual(ops(b),originals);
      assert.deepEqual(storedScheduleConflicts(b.db),records);
      assert.deepEqual(collectSyncDecisions(b.db),[]);
      assert.ok(!b.db.getSetting('syncResolution:'+record.file));
      return;
    }
    assert.equal(isObsoleteConflict(b.db,record.detail),false);
    const resolution=choose('incoming');
    assert.equal(resolution.operationId,last.id);
    assert.deepEqual(choose('incoming'),resolution);
    assert.throws(()=>choose('local'));
    await restart();
    assert.deepEqual(state(b),state(a));
    assert.ok(storedScheduleConflicts(b.db).find(r=>r.file===record.file)?.archived);
    assert.equal(syncDecisionFor(b.db,record.detail).choice,'incoming');
    const decisions=collectSyncDecisions(b.db);
    assert.equal(decisions.length,1);
    for(const event of events)assert.deepEqual(ops(b).find(o=>o.id===event.id),event);
    applySyncOps(a.db,ops(b));
    assert.deepEqual(applySyncDecisions(a.db,decisions),{applied:1,errors:[]});
    await restart();
    for(const [from,to] of [[a,b],[b,a]]){
      assert.equal(applySyncOps(to.db,ops(from)).applied,0);
      assert.deepEqual(applySyncDecisions(to.db,collectSyncDecisions(from.db)),{applied:0,errors:[]});
      assert.equal(storedScheduleConflicts(to.db).filter(r=>!r.archived).length,0);
      assert.equal(state(to).review.enabled,1);
    }
    assert.deepEqual(state(a),state(b));
    assert.deepEqual(a.study.cardInfo({id}).history,b.study.cardInfo({id}).history);
  });
}
