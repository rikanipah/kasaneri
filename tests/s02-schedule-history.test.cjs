/** 双端 V48，核对历史事件身份与撤销标记，不以反向状态推断用户撤销。 */
const test=require('node:test'),assert=require('node:assert/strict');
const {join}=require('node:path'),{tmpdir}=require('node:os'),{mkdtempSync,rmSync}=require('node:fs');
const {Repository,StudyService,ContentJournal,openLibraryV48,collectSyncIds,collectSyncOps,applySyncOps,collectClearMarkers,applyClearMarkers}=
  require('../dist/storage-test.cjs');

async function pair(t) {
  const root=mkdtempSync(join(tmpdir(),'schedule-history-')),peers=[];
  let now=Date.now()-86400000*4;
  t.after(()=>{for(const p of peers)p.db.close();rmSync(root,{recursive:true,force:true,maxRetries:3})});
  async function init(p){p.s=await StudyService.create(p.db,()=>now);p.j=new ContentJournal(p.db)}
  for(const name of ['A','B']){
    const path=join(root,name),{repository:db}=await openLibraryV48(path,join(root,'backup'),now);
    const p={path,db};peers.push(p);await init(p);
  }
  const [a,b]=peers;
  const folder=a.db.create({kind:'folder',title:'folder'}).node.id;
  await a.s.hierarchyChanged();
  function make(parentId=folder){
    const id=a.db.create({kind:'topic',parentId,title:'test',content:'body'}).node.id;
    a.s.register(id);
    return id;
  }
  async function send(){
    b.j.receive(a.j.captureDirty());
    for(const {nodeId,result} of b.j.applyPending()){
      assert.equal(result.status,'applied');
      b.s.register(nodeId);
    }
    await b.s.hierarchyChanged();
  }
  function incoming(peer,ops){
    const result=applySyncOps(peer.db,ops);
    assert.equal(result.conflicts.length,0);
    peer.s.invalidate();
    return result;
  }
  const events=(id,p=a)=>collectSyncOps(p.db,collectSyncIds(p.db,true)).filter(op=>op.nodeId===id);
  function check(id){
    const history=(p,category)=>p.s.cardInfo({id,category}).history;
    for(const category of ['all','operation','todo','review'])
      assert.deepEqual(history(b,category),history(a,category));
    for(const flag of ['hold','buriedTodo'])assert.equal(b.s.nodeState(id)[flag],a.s.nodeState(id)[flag]);
    assert.deepEqual(b.db.getSetting('readingPendingGrade:'+id),a.db.getSetting('readingPendingGrade:'+id));
    return history(a,'all');
  }
  async function repeat(id){
    assert.equal(incoming(a,events(id,b)).applied,0);
    assert.equal(incoming(b,events(id)).applied,0);
    for(const p of peers){p.db.close();p.db=new Repository(p.path);await init(p)}
    check(id);
  }
  return {a,b,make,send,events,check,incoming,repeat,tick:()=>now+=1000};
}

for(const reverse of [false,true])test('首摘、留存、搁置的历史身份与撤销标志 · '+(reverse?'撤销先到':'按序'),async t=>{
  const {a,b,make,send,events,check,incoming,repeat,tick}=await pair(t);
  for(const label of ['制卡后待评价','留存判断','搁置']){
    const id=make();await send();tick();
    let undo;
    if(label==='制卡后待评价'){
      const first=make(id),extra=make(id);
      assert.equal(a.s.recordDirectExcerpt(id,first),true);
      assert.equal(a.s.recordDirectExcerpt(id,extra),false);
      await send();
      undo=()=>{a.s.undoDirectExcerpt(extra);a.s.undoDirectExcerpt(first)};
    }else if(label==='留存判断'){
      const key=a.s.setHold(id,true);undo=()=>a.s.setHold(id,false,key);
    }else{
      const key=a.s.setTodoBuried(id,true).eventId;undo=()=>a.s.setTodoBuried(id,false,key);
    }
    const [first]=events(id);
    if(!reverse){
      incoming(b,[first]);
      const rows=check(id);
      assert.equal(rows.length,1);assert.equal(rows[0].undone,false);
    }
    tick();undo();
    const compensation=events(id).find(op=>op.id!==first.id);
    incoming(b,[compensation]);
    if(reverse){
      assert.equal(b.s.cardInfo({id,category:'all'}).total,0);
      incoming(b,[first]);
    }
    const rows=check(id);
    assert.equal(rows.length,1);assert.equal(rows[0].label,label);assert.equal(rows[0].undone,true);
    await repeat(id);
  }
});

test('普通取消与撤销取消留存保留各自身份，不得借用异卡补偿或本地撤销权',async t=>{
  const {a,b,make,send,events,check,incoming,tick,repeat}=await pair(t);
  const id=make(),other=make();await send();tick();
  const original=a.s.setHold(id,true);
  a.s.setHold(other,true);
  incoming(b,events(id));incoming(b,events(other));
  assert.throws(()=>b.s.setHold(id,false,original));
  tick();const release=a.s.setHold(id,false);
  incoming(b,events(id));
  assert.deepEqual(check(id).map(row=>row.undone),[false,false]);
  tick();a.s.setHold(id,true,release);
  const reverse=events(id).find(op=>JSON.parse(op.details).undoScheduleId);
  incoming(b,[{...reverse,nodeId:other}]);
  assert.equal(check(other)[0].undone,false);
  incoming(b,[reverse]);
  assert.deepEqual(check(id).map(row=>row.undone),[true,false]);
  await repeat(id);
  b.s.setHold(id,false);
  assert.equal(b.s.nodeState(id).hold,false);
});

for(const reverse of [false,true])test('首摘和已撤销首摘的清除凭据 · '+(reverse?'接收端发起':'首摘端发起'),async t=>{
  const {a,b,make,send,events,incoming,tick,repeat}=await pair(t);
  const [src,dst]=reverse?[b,a]:[a,b];
  for(const undone of [false,true]){
    const id=make(),child=make(id);
    await send();tick();a.s.recordDirectExcerpt(id,child);
    if(undone){tick();a.s.undoDirectExcerpt(child)}
    const ops=events(id);
    incoming(b,ops);
    tick();src.s.clearMemoryHistory(id);
    const marker=collectClearMarkers(src.db).find(item=>item.cardId===id);
    assert.ok(marker);
    assert.equal(applyClearMarkers(dst.db,[marker]).applied,1);
    await repeat(id);
    assert.equal(incoming(dst,ops).applied,0);
    assert.deepEqual(dst.s.cardInfo({id,category:'all'}).history.map(row=>row.id),[marker.clearId]);
  }
});

test('缺少对应公开首摘凭据时保留本机孤立记录，不能盲目清除',async t=>{
  const {a,b,make,send,events,incoming,tick}=await pair(t);
  const id=make(),child=make(id);
  await send();tick();a.s.recordDirectExcerpt(id,child);
  incoming(b,events(id));
  a.db.query("UPDATE study_operations SET event_id='orphan' WHERE node_id=? AND session_id='card-history-v1'").run(id);
  tick();b.s.clearMemoryHistory(id);
  assert.equal(applyClearMarkers(a.db,collectClearMarkers(b.db)).applied,0);
  assert.equal(a.s.cardInfo({id,category:'all'}).history[0].id,'orphan');
});
