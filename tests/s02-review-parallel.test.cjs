/** 同一学习日、相同基线的并行暂停。再加入后不能静默分裂为两个队列。 */
const test=require('node:test'),assert=require('node:assert/strict');
const {join,resolve}=require('node:path'),{tmpdir}=require('node:os'),fs=require('node:fs');
const {Repository,openLibraryV48,StudyService,applySyncOps,collectSyncIds,collectSyncOps,
  storedScheduleConflicts,resolveSyncConflict}=require(resolve('dist/storage-test.cjs'));

for(const learned of [false,true])for(const earlier of [true,false])
test((learned?'已有记忆':'新卡')+'两端离线暂停，'+(earlier?'先':'后')+'暂停的一端再加入，三端历史与冲突可恢复',async t=>{
  const dir=fs.mkdtempSync(join(tmpdir(),'review-parallel-')),peers=[];
  t.after(()=>{for(const p of peers)p.db.close();fs.rmSync(dir,{recursive:true,force:true,maxRetries:3})});
  let now=new Date().setHours(12,0,0,0)-2*86400000;
  const base=join(dir,'seed'),db=(await openLibraryV48(base,join(dir,'backup'),now)).repository;
  const study=await StudyService.create(db,()=>now);
  const parentId=db.create({kind:'folder',title:'folder'}).node.id;
  await study.hierarchyChanged();
  const id=db.create({kind:'cloze',parentId,title:'card',content:'Q',answer:'A'}).node.id;
  study.register(id);study.setEnabled(id,true);
  if(learned){
    now+=1000;
    const {item,sessionId}=study.startDeck(parentId,'cards');
    study.grade({sessionId,token:item.token,revision:item.revision,rating:4});
    study.stop('cards');
    // 保留记忆再加入后，下一轮相同操作将得到完全相同的前后排程。
    now+=1000;study.setEnabled(id,false);
    now+=1000;study.setEnabled(id,true,'preserve');
  }
  db.close();
  async function open(p){
    p.db?.close();p.db=new Repository(p.path);p.s=await StudyService.create(p.db,()=>now);
  }
  for(const name of ['a','b','c']){
    const p={path:join(dir,name)};fs.cpSync(base,p.path,{recursive:true});await open(p);peers.push(p);
  }
  const [a,b,c]=peers;
  const change=(p,enabled)=>{now+=1000;p.s.setEnabled(id,enabled)};
  const info=p=>p.s.cardInfo({id,category:'all'});
  const send=(from,to)=>{applySyncOps(to.db,collectSyncOps(from.db,collectSyncIds(from.db,true)));to.s.invalidate()};
  change(a,false);
  if(earlier)change(a,true);
  change(c,false);
  if(!earlier)change(c,true);
  const expected=[...new Map([a,c].flatMap(p=>info(p).history.map(e=>[e.id,e]))).values()].sort((x,y)=>y.at-x.at);
  assert.equal(expected.length,learned?7:4);
  const [first,last]=earlier?[c,a]:[a,c];
  send(first,b);send(b,last);send(last,b);send(b,first);
  for(const p of peers)await open(p);
  for(const from of peers)for(const to of peers)if(from!==to)send(from,to);
  const states=peers.map(p=>{
    const r=info(p);assert.deepEqual(r.history,expected);
    return [r.reviewEnabled,r.pushEnabled,r.dueAt,r.pushDueAt,p.db.getSetting('todoOrigin:'+id)];
  });
  if(states.every(state=>JSON.stringify(state)===JSON.stringify(states[0]))){
    assert.equal(states[0][0],true);
    change(b,false);
    const latest=info(b).history[0];
    send(b,c);send(c,a);send(a,b);
    for(const p of peers){
      const r=info(p);
      assert.equal(r.reviewEnabled,false);
      assert.equal(r.pushEnabled,true);
      assert.deepEqual(r.history,[latest,...expected]);
    }
    return;
  }
  const openIssues=peers.flatMap(p=>storedScheduleConflicts(p.db)
    .filter(r=>!r.archived&&r.detail.nodeId===id).map(r=>({p,...r})));
  assert.ok(openIssues.length,'三端状态不同且无待处理冲突 '+JSON.stringify(states));
  const {p,file,detail}=openIssues[0];
  for(const choice of ['local','incoming']){
    const rollback=new Error('rollback');
    assert.throws(()=>p.db.transaction(()=>{
      const decision=resolveSyncConflict(p.db,file,detail,choice);
      assert.equal(decision.operationId,detail[choice].id);
      throw rollback;
    }),e=>e===rollback);
  }
});
