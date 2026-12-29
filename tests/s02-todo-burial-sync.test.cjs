/** 双端日切时间不同，待办搁置同步发送端的绝对截止时间，撤销和重放不能改写原排程。 */
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {mkdtempSync,rmSync}=require('node:fs');
const {Repository,StudyService,openLibraryV48,ContentJournal,collectSyncIds,collectSyncOps,applySyncOps}=
  require('../dist/storage-test.cjs');

async function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'burial-sync-'));
  let now=new Date(Date.now()-100*86400000).setUTCHours(12,0,0,0);
  const peers=[];
  const service=async p=>{p.s=await StudyService.create(p.db,()=>now)};
  t.after(()=>{for(const p of peers)p.db.close();rmSync(dir,{recursive:true,force:true})});
  for(const hour of [4,7]){
    const path=join(dir,''+hour);
    const p={path,db:(await openLibraryV48(path,join(dir,'backups'),now)).repository};
    peers.push(p);await service(p);
    const cfg=p.s.config();
    await p.s.saveConfig({...cfg,settings:{...cfg.settings,dayStartHour:hour}});
  }
  const [a,b]=peers;
  const folder=a.db.create({kind:'folder',title:'夹'}).node.id;
  const id=a.db.create({parentId:folder,kind:'topic',title:'待办',content:'正文'}).node.id;
  a.s.register(id);await a.s.hierarchyChanged();
  const incoming=new ContentJournal(b.db);
  incoming.receive(new ContentJournal(a.db).captureDirty());
  for(const {nodeId,result} of incoming.applyPending()){
    assert.equal(result.status,'applied');b.s.register(nodeId);
  }
  await b.s.hierarchyChanged();
  now=new Date(now+60*86400000).setUTCHours(12,0,0,0);
  const until=new Date(now).setUTCHours(28,0,0,0);
  const row=p=>p.db.query('SELECT enabled,due_at,interval_ms,reps,last_read_at,buried_until FROM reading_state WHERE node_id=?').get(id);
  const original={...row(a)};
  assert.deepEqual({...row(b)},original);
  const pushes=p=>{
    const card=p.s.startDeck(folder,'reading').item;
    p.s.stop('reading');
    return card?.id===id;
  };
  assert.ok(pushes(a)&&pushes(b));
  const restart=async()=>{b.db.close();b.db=new Repository(b.path);await service(b)};
  const ops=()=>collectSyncOps(a.db,collectSyncIds(a.db,true)).filter(op=>op.nodeId===id&&op.kind==='schedule');
  const deliver=(...events)=>{
    const result=applySyncOps(b.db,events);
    assert.deepEqual(result.conflicts,[]);assert.equal(result.deferred,0);
    b.s.invalidate();return result;
  };
  const check=(until=0)=>{
    assert.deepEqual({...row(b)},{...original,buried_until:until});
    assert.equal(b.s.nodeState(id).buriedTodo,until>now);
    assert.equal(pushes(b),until<=now);
  };
  const toggle=(on,key)=>a.s.setTodoBuried(id,on,key).eventId;
  return {id,a,b,row,until,restart,deliver,ops,check,toggle,advance:value=>now=value};
}

test('待办搁置按发送端日切停推，重开不丢失，到期不延长',async t=>{
  const {a,b,until,row,toggle,ops,deliver,restart,check,advance}=await fixture(t);
  toggle(true);
  assert.equal(row(a).buried_until,until);
  const [on]=ops();
  assert.equal(JSON.parse(on.afterState).buriedUntil,until);
  assert.equal(deliver(on).applied,1);
  check(until);
  assert.equal(deliver(on).applied,0);
  await restart();check(until);
  advance(until-1);check(until);
  advance(until);
  assert.equal(deliver(on).applied,0);
  assert.equal(row(b).due_at,row(a).due_at);
  assert.equal(b.s.nodeState(on.nodeId).buriedTodo,false);
  const item=b.s.startDeck(b.db.getNode(on.nodeId).parentId,'reading').item;
  assert.equal(item.id,on.nodeId);
  b.s.stop('reading');
});

test('同毫秒搁置、解除，先收解除再补发搁置不复活，撤销解除还原原期限',async t=>{
  const {until,toggle,ops,deliver,restart,check}=await fixture(t);
  toggle(true);const offId=toggle(false);
  const [on,off]=ops();
  assert.equal(on.reviewedAt,off.reviewedAt);
  assert.equal(off.id,offId);
  deliver(off);await restart();deliver(on);check();
  toggle(true,offId);
  const revert=ops().find(op=>op.id!==on.id&&op.id!==off.id);
  deliver(revert);check(until);
  assert.equal(deliver(revert,off,on).applied,0);
  await restart();check(until);
});

test('撤销解除先到，原搁置最后到，抵消对不能阻断有效搁置',async t=>{
  const {until,toggle,ops,deliver,restart,check}=await fixture(t);
  toggle(true);const offId=toggle(false);toggle(true,offId);
  const list=ops();
  assert.equal(list.length,3);
  for(const item of list.reverse())deliver(item);
  await restart();check(until);
  assert.equal(deliver(...list).applied,0);check(until);
});

test('撤销搁置先到，重发和重开不能再停推；无效截止和序号拒绝落库',async t=>{
  const {toggle,ops,deliver,restart,check}=await fixture(t);
  const id=toggle(true);
  const [on]=ops();
  for(const value of [-1,1.5,on.reviewedAt,on.reviewedAt+3*86400000,'later']){
    const tampered={...on,afterState:JSON.stringify({...JSON.parse(on.afterState),buriedUntil:value})};
    assert.equal(deliver(tampered).skipped,1);check();
  }
  assert.equal(deliver({...on,details:JSON.stringify({...JSON.parse(on.details),burialOrder:-1})}).skipped,1);
  toggle(false,id);
  const undo=ops().find(op=>op.id!==on.id);
  deliver(undo);await restart();deliver(on);check();
  assert.equal(deliver(on,undo).applied,0);check();
});

test('本机后来独立搁置，迟到的旧端解除不能覆盖本机新期限',async t=>{
  const {id,b,row,toggle,ops,deliver,restart,check,advance,until}=await fixture(t);
  toggle(true);toggle(false);
  advance(until-10000);
  b.s.setTodoBuried(id,true);
  const own=row(b).buried_until;
  assert.notEqual(own,until);
  deliver(...ops().reverse());
  await restart();check(own);
});
