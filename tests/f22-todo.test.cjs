/** 已升级优先度的待办库，核对实际服务的排程、实时排序与历史事实。 */
const {test}=require('node:test'),assert=require('node:assert/strict');
const {mkdtempSync,rmSync}=require('node:fs'),{tmpdir}=require('node:os'),{join}=require('node:path');
const {Repository,StudyService,migrateNodePriorityV48}=require('../dist/storage-test.cjs');
const day=86400000,start=+new Date(2026,0,1,4);
async function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'todo22-'));let db=new Repository(dir);
 migrateNodePriorityV48(db);db.close();db=new Repository(dir);
 t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true})});
 const clock={now:start};let s=await StudyService.create(db,()=>clock.now);
 const parentId=db.create({kind:'folder',title:'目录'}).node.id;await s.hierarchyChanged();
 function make(title,priority=5,kind='topic'){
 const {node}=db.create({kind,parentId,title});
 db.save({id:node.id,revision:node.revision,content:'题',answer:kind==='cloze'?'答':''});s.register(node.id);s.setPriority(node.id,priority);assert.equal(db.getNode(node.id).priority,priority);
 return node.id;
 }
 const row=id=>db.query('select * from reading_state where node_id=?').get(id);
 const grade=(snap,action)=>s.grade({sessionId:snap.sessionId,token:snap.item.token,revision:snap.item.revision,action});
 const focus=id=>s.focus(id,'reading');
 const restart=async()=>{db.close();db=new Repository(dir);s=await StudyService.create(db,()=>clock.now);s.start(parentId,'reading')};
 return {get db(){return db},get s(){return s},parentId,make,row,grade,focus,clock,restart};
}
test('连续评价的六条曲线按期取整，预览等于实写，重开延续',async t=>{
 const f=await fixture(t);
 // 本例连续评价 20 次只检验间隔曲线，留存中断和恢复由 later-threshold 单独覆盖。
 const config=f.s.config();
 await f.s.saveConfig({...config,settings:{...config.settings,laterThreshold:0}});
 const cases=[[10,'read',[1,2,3,5,10,19,54]],[5,'read',[1,2,3,6,15,39,157]],[0,'read',[1,2,3,7,22,66,294]],[10,'later',[1,1,2,2,2,2,2]],[5,'later',[1,1,2,2,3,3,3]],[0,'later',[1,1,2,3,4,4,5]]];
 for(const [p,action,want] of cases){
  const id=f.make(action+p,p);f.s.start(f.parentId,'reading');const actual=[];
  for(let n=1;n<=20;n++){
   if(n===10)await f.restart();
   const a=f.focus(id);f.grade(a,action);const row=f.row(id);
   assert.equal(row.reps,n);assert.equal(row.due_at,a.item.pushPreview[action]);
   if([1,2,3,5,8,12,20].includes(n))actual.push((row.due_at-f.clock.now)/day);
   f.clock.now=row.due_at;
  }
  assert.deepEqual(actual,want);
 }
 assert.equal(f.db.query('select count(*) n from reading_log').get().n,120)
});
test('跨批次最高优先度先出，置尾期间新到期卡在队尾之前',async t=>{
 const f=await fixture(t),ids=[];f.db.transaction(()=>{for(let i=0;i<501;i++)ids.push(f.make('卡'+i,i===500?10:1))});
 const first=f.s.start(f.parentId,'reading');assert.equal(first.item.id,ids[500]);
 const second=f.grade(first,'soon');assert.notEqual(second.item.id,ids[500]);
 const next=f.make('新增',10);assert.equal(f.grade(second,'read').item.id,next);
 assert.equal(f.db.query('select count(*) n from reading_log').get().n,1);
});
test('同日改评按日初状态重算，撤销只标记事实，切换行为另起周期',async t=>{
 const f=await fixture(t),id=f.make('同日',0);f.s.start(f.parentId,'reading');
 f.grade(f.focus(id),'read');f.clock.now+=day;
 f.grade(f.focus(id),'read');const second=f.row(id);assert.equal(second.reps,2);
 f.clock.now+=1000;f.grade(f.focus(id),'later');assert.equal(f.row(id).reps,1);
 const saved=()=>f.db.query('select event_id,reviewed_at,action,before_state,after_state from reading_log order by rowid').all();
 const before=saved();assert.equal(before.length,3);f.s.undo();assert.deepEqual(saved(),before);
 assert.equal(f.db.query('select count(*) n from reading_log where undone_at is not null').get().n,1);
 assert.equal(f.row(id).due_at,second.due_at);
 f.grade(f.focus(id),'read');assert.equal(f.row(id).reps,2);
 f.clock.now=f.row(id).due_at;f.grade(f.focus(id),'later');assert.equal(f.row(id).reps,1);
});
test('调整优先度保留精确进度，同日往返不丢天数，已到期不后推',async t=>{
 const f=await fixture(t),id=f.make('换档',0);f.s.start(f.parentId,'reading');
 for(let n=1;n<=12;n++){f.grade(f.focus(id),'read');if(n!==12)f.clock.now=f.row(id).due_at}
 const original=f.row(id);f.clock.now+=day*53;
 f.s.setPriority(id,10);assert.equal(f.row(id).due_at,f.clock.now+4*day);
 f.s.setPriority(id,0);assert.equal(f.row(id).due_at,original.due_at);
 f.clock.now=original.due_at;f.s.setPriority(id,10);assert.equal(f.row(id).due_at,original.due_at);
});
test('逾期读完吸收逾期，稍后不吸收；提前按比例缩短且至少一天',async t=>{
 const f=await fixture(t);const cfg=f.s.config();await f.s.saveConfig({settings:{...cfg.settings,readingInitialDays:10,readingLaterDays:10},shortcuts:cfg.shortcuts});
 for(const action of ['read','later'])for(const elapsed of [2,10,20]){
 const id=f.make(action+elapsed,5);f.s.start(f.parentId,'reading');f.grade(f.focus(id),action);
 f.clock.now+=elapsed*day;f.grade(f.focus(id),action);
 const full=action==='read'?Math.max(10,elapsed)*1.8825:30-20*Math.exp(-.36/2**.8);
 assert.equal((f.row(id).due_at-f.clock.now)/day,Math.max(1,Math.round(full*Math.min(1,elapsed/10))));
 }
});
test('同档先比较相对逾期，置尾按操作次序，修改初始值不改旧卡',async t=>{
 const f=await fixture(t);
 async function setDays(readingInitialDays){
 const cfg=f.s.config();await f.s.saveConfig({settings:{...cfg.settings,readingInitialDays},shortcuts:cfg.shortcuts});
 }
 await setDays(10);const slow=f.make('长间隔');await setDays(2);const fast=f.make('短间隔');
 f.s.start(f.parentId,'reading');f.grade(f.focus(slow),'read');assert.equal(f.row(slow).due_at,start+10*day);
 f.clock.now+=10*day;f.grade(f.focus(fast),'read');assert.equal(f.row(fast).due_at,start+12*day);
 f.clock.now+=4*day;
 const first=f.s.start(f.parentId,'reading');assert.equal(first.item.id,fast);
 const second=f.grade(first,'soon');assert.equal(second.item.id,slow);
 const third=f.grade(second,'soon');assert.equal(third.item.id,fast);
 assert.equal(f.grade(third,'read').item.id,slow);
});
test('换档剩半天及两天半均向上取整，当天调回恢复原日期',async t=>{
 const f=await fixture(t);
 for(const [initial,p,n,elapsed,target,remaining] of [[1,0,8,21,9,1],[4,2,4,15,10,3]]){
 const cfg=f.s.config();await f.s.saveConfig({settings:{...cfg.settings,readingInitialDays:initial},shortcuts:cfg.shortcuts});
 const id=f.make('半天'+p,p);f.s.start(f.parentId,'reading');
 for(let i=1;i<=n;i++){f.grade(f.focus(id),'read');if(i<n)f.clock.now=f.row(id).due_at}
 const original=f.row(id).due_at;f.clock.now+=elapsed*day;
 f.s.setPriority(id,target);assert.equal(f.row(id).due_at,f.clock.now+remaining*day);
 f.s.setPriority(id,p);assert.equal(f.row(id).due_at,original);
 }
});
test('单卡置尾无操作，撤销多卡置尾使被替换卡的旧评价凭据失效',async t=>{
 const f=await fixture(t),id=f.make('A',9);
 const a=f.s.startDeck(f.parentId,'reading'),same=f.grade(a,'soon');
 assert.equal(same.item.token,a.item.token);
 const other=f.make('B',7),b=f.grade(same,'soon');assert.equal(b.item.id,other);
 const restored=f.s.unqueue(id);assert.equal(restored.item.id,id);
 assert.notEqual(restored.item.token,b.item.token);
 assert.throws(()=>f.grade(b,'read'));
 assert.equal(f.db.query('select count(*) n from reading_log').get().n,0);
 assert.equal(f.grade(restored,'read').item.id,other);
});

test('待办预览可在只读库反复执行，主动改期中断时优先度与周期一起回滚', async t => {
  const f = await fixture(t);
  const id = f.make('排程读写边界', 0);
  f.s.start(f.parentId, 'reading');
  for (let n = 1; n <= 6; n++) {
    f.grade(f.focus(id), 'read');
    if (n < 6) f.clock.now = f.row(id).due_at;
  }
  const expected = f.focus(id).item.pushPreview;
  const snapshot = () => ({
    row: f.row(id),
    priority: f.db.getNode(id).priority,
    adjustment: f.db.getSetting('todoAdjustment:' + id),
    history: f.db.query('SELECT count(*) AS n FROM reading_log WHERE node_id=?').get(id).n,
  });
  const before = snapshot();
  const changes = () => f.db.query('SELECT total_changes() AS n').get().n;
  const prior = changes();
  f.db.db.exec('PRAGMA query_only=ON');
  try {
    assert.throws(() => f.db.reading.retimeTodo(id, 0, 0), { errcode: 8 });
    for (let run = 0; run < 2; run++) {
      const item = f.s.snapshot('reading').item;
      assert.equal(item.id, id);
      assert.equal(item.priority, 0);
      assert.deepEqual(item.pushPreview, expected);
    }
    assert.equal(changes(), prior);
  } finally {
    f.db.db.exec('PRAGMA query_only=OFF');
  }
  const original = f.db.reading.retimeTodo.bind(f.db.reading);
  const fault = t.mock.method(f.db.reading, 'retimeTodo', (...args) => {
    original(...args);
    assert.notDeepEqual(f.row(id), before.row);
    assert.notDeepEqual(f.db.getSetting('todoAdjustment:' + id), before.adjustment);
    throw Error('interrupted retiming');
  });
  try {
    assert.throws(() => f.s.setPriority(id, 10), /interrupted retiming/);
  } finally {
    fault.mock.restore();
  }
  assert.deepEqual(snapshot(), before);
  f.s.setPriority(id, 10);
  const after = snapshot();
  assert.equal(after.priority, 10);
  assert.equal(after.adjustment.cycle.priority, 10);
  assert.equal(after.adjustment.cycle.due, after.row.due_at);
  assert.ok(after.row.due_at < before.row.due_at);
  assert.equal(after.history, before.history);
});
