/** 同步正文暂未到达时，保留合法事件。持久化、先到删除、错误负载、端点清除分开验证。 */
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {join}=require('node:path'), {tmpdir}=require('node:os');
const {mkdtempSync,rmSync}=require('node:fs');
const {Repository,openLibraryV48,CardDependencies,CardRelations,collectSyncOps,collectSyncIds,applySyncOps,
  replayPendingSyncOps,createEventIndexReader}=require('../dist/storage-test.cjs');
const pending=db=>db.query("SELECT count(*) n FROM settings WHERE key GLOB 'syncPendingOp:memory:*'").get().n;
const count=db=>['card_relations','card_dependency_overrides'].map(t=>db.query('SELECT count(*) n FROM '+t).get().n);
async function setup(t){
  const root=mkdtempSync(join(tmpdir(),'pending-relations-'));
  const f={};
  t.after(()=>{f.a?.close();f.b?.close();rmSync(root,{recursive:true,force:true})});
  const a=f.a=(await openLibraryV48(join(root,'a'),join(root,'bak'),Date.now())).repository;
  const b=f.b=(await openLibraryV48(join(root,'b'),join(root,'bak'),Date.now())).repository;
  f.restart=()=>{f.b.close();return f.b=new Repository(join(root,'b'))};
  const folder=a.create({kind:'folder',title:'夹'}).node;
  const [x,y]=['甲','乙'].map(title=>a.create({kind:'cloze',title,parentId:folder.id,content:'题',answer:'答'}).node)
    .sort((a,b)=>a.id.localeCompare(b.id));
  f.x=x; f.y=y;
  b.writeSyncedNode(folder,null);
  new CardRelations(a).addRelated(x.id,y.id,'child');
  new CardDependencies(a).setOverride(y.id,x.id,'require',null);
  f.ops=collectSyncOps(a,collectSyncIds(a,true)).filter(op=>op.kind==='memory');
  assert.deepEqual(f.ops.map(op=>op.action).sort(),['prerequisite','relation']);
  return f;
}
test('关系、先修两端缺正文，重启后只补正文，无需对端重发',async t=>{
  const f=await setup(t),{x,y,ops}=f;
  assert.equal(applySyncOps(f.b,[...ops,...ops]).deferred,4);
  assert.equal(pending(f.b),2);
  const db=f.restart();
  db.writeSyncedNode(x,null);
  assert.equal(replayPendingSyncOps(db).applied,0);
  assert.equal(pending(db),2);
  db.writeSyncedNode(y,null);
  assert.equal(replayPendingSyncOps(db).applied,2);
  assert.equal(pending(db),0);
  assert.deepEqual(count(db),[1,1]);
  assert.equal(applySyncOps(db,ops).applied,0);
  assert.deepEqual(count(db),[1,1]);
});
test('缺正文时错误角色、锚点、模式、来源和端点不暂存，不产生事件回执',async t=>{
  const {b,ops}=await setup(t);
  const bad=[];
  for(const op of ops){
    const edge=JSON.parse(op.afterState);
    const changes=op.action==='relation'?[{role:'other'},{anchor:{}},{kind:'unknown'}]:
      [{mode:'unknown'},{origin:'unknown'},{dependentAnchor:{}}];
    for(const fields of changes)bad.push({...op,afterState:JSON.stringify({...edge,payload:{...edge.payload,...fields}})});
    bad.push({...op,nodeId:'different'},{...op,afterState:'{'},{...op,afterState:JSON.stringify({...edge,b:edge.a})});
  }
  assert.equal(applySyncOps(b,bad).skipped,bad.length);
  assert.equal(pending(b),0);
  assert.deepEqual(count(b),[0,0]);
  assert.deepEqual(createEventIndexReader(b).listing(true,true).retiredIds,[]);
  assert.equal(applySyncOps(b,ops).deferred,2);
});
test('正文未到已有更新删除和先修忽略，旧暂存重放不能覆盖',async t=>{
  const {a,b,x,y,ops}=await setup(t);
  assert.equal(applySyncOps(b,ops).deferred,2);
  new CardRelations(a).remove(x.id,{parentId:x.id,childId:y.id,kind:'related'});
  new CardDependencies(a).setOverride(y.id,x.id,'ignore','require');
  const later=collectSyncOps(a,collectSyncIds(a,true)).filter(op=>op.kind==='memory'&&!ops.some(old=>old.id===op.id));
  assert.equal(later.length,2);
  applySyncOps(b,later);
  b.writeSyncedNode(y,null);b.writeSyncedNode(x,null);
  replayPendingSyncOps(b);
  assert.equal(pending(b),0);
  assert.deepEqual(count(b),[0,1]);
  assert.equal(b.query('SELECT mode FROM card_dependency_overrides').get().mode,'ignore');
  assert.equal(applySyncOps(b,ops).applied,0);
});
test('暂存后端点已彻底删除，登记关系回执，恢复后允许重放',async t=>{
  const {b,x,y,ops}=await setup(t);
  b.writeSyncedNode(x,null);
  assert.equal(applySyncOps(b,ops).deferred,2);
  b.remove(x.id,'branch');b.trashPurge(x.id);
  assert.equal(replayPendingSyncOps(b).skipped,2);
  assert.equal(pending(b),0);
  assert.deepEqual(createEventIndexReader(b).listing(true,true).retiredIds.sort(),ops.map(o=>o.id).sort());
  b.writeSyncedNode(x,null);b.writeSyncedNode(y,null);
  assert.equal(applySyncOps(b,ops).applied,2);
});
