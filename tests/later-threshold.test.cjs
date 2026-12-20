/** 正式稍后累计按卡计数，核对留存来源、撤销、跨库重放和文件夹覆盖。 */
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {join}=require('node:path');
const {mkdtempSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {openLibraryV48,StudyService,ContentJournal,applySyncOps,collectSyncOps}=require('../dist/storage-test.cjs');

async function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'kn-later-'));
 let now=Date.now()-50000;
 const peers=[];
 t.after(()=>{for(const p of peers)p.db.close();rmSync(dir,{recursive:true,force:true})});
 for(const name of ['a','b']){
   const {repository:db}=await openLibraryV48(join(dir,name),join(dir,'backup'),now);
   const s=await StudyService.create(db,()=>now);
   peers.push({db,s,journal:new ContentJournal(db)});
 }
 const [a,b]=peers;
 const {s,db}=a;
 const root=db.create({kind:'folder',title:'R'}).node.id;
 const child=db.create({kind:'folder',title:'C',parentId:root}).node.id;
 await s.hierarchyChanged();
 const id=db.create({kind:'topic',parentId:child,title:'Card',content:'Text'}).node.id;
 s.register(id);
 const tags=(p=a)=>p.db.nodes.cardTags(id).sort();
 const grade=(action='later')=>{now+=1000;return s.gradeTreeReading({id,action})};
 const save=async settings=>{const c=s.config();await s.saveConfig({...c,settings:{...c.settings,...settings}})};
 return {a,b,s,db,root,child,id,tags,grade,save,tick:()=>now+=1000};
}
test('later 默认 8 次，读完不重置，自动留存和撤销原子恢复',async t=>{
 const {db,s,id,tags,grade,tick}=await fixture(t);
 for(let i=0;i<7;i++)grade();
 grade('read');
 assert.deepEqual(tags(),[]);
 const event=grade();
 assert.deepEqual(tags(),['hold','later']);
 assert.equal(db.reading.laterCount(id),8);
 tick();s.undo(event);
 assert.equal(db.reading.laterCount(id),7);
 assert.deepEqual(tags(),[]);
 grade();tick();s.setHold(id,false);
 assert.deepEqual(tags(),['later']);
 for(let i=0;i<3;i++)grade();
 assert.deepEqual(tags(),['later']);
 grade();assert.deepEqual(tags(),['hold','later']);
});
test('later 文件夹逐项继承、只标注、奇数半阈值进位、手动移除与关闭',async t=>{
 const {s,id,root,child,tags,grade,save}=await fixture(t);
 await save({laterFolders:{[root]:{threshold:3},[child]:{action:'tag'}}});
 grade();grade();grade();assert.deepEqual(tags(),['later']);
 s.setCardTag(id,'later',false);grade();assert.deepEqual(tags(),[]);
 grade();assert.deepEqual(tags(),['later']);
 s.setCardTag(id,'later',false);
 await save({laterThreshold:0,laterFolders:{}});
 grade();grade();grade();assert.deepEqual(tags(),[]);
});
test('later 另一端接收原决定，重复投递、留存取消和撤销不重复计数',async t=>{
 const {a,b,id,tags,grade,save,tick}=await fixture(t);
 await save({laterThreshold:1});
 b.journal.receive(a.journal.captureDirty());
 for(const {nodeId,result} of b.journal.applyPending())if(result.status==='applied')b.s.register(nodeId);
 await b.s.hierarchyChanged();
 const event=grade();
 const send=()=>{
   const ids=a.db.query("SELECT event_id FROM study_operations WHERE node_id=? AND session_id='sync-schedule-v1' ORDER BY rowid").all(id).map(x=>x.event_id);
   const result=applySyncOps(b.db,collectSyncOps(a.db,[event,...ids]));
   assert.equal(result.conflicts.length,0);
 };
 send();send();assert.deepEqual(tags(b),['hold','later']);
 assert.equal(b.db.reading.laterCount(id),1);
 tick();a.s.undo(event);send();
 assert.deepEqual(tags(b),[]);
 assert.equal(b.db.reading.laterCount(id),0);
});

test('队列置底不计数，正式稍后移出队列，撤销恢复原卡和原排程',async t=>{
 const {db,s,id,child,tags,save,tick}=await fixture(t);
 await save({laterThreshold:1});
 const submit=(snap,action)=>s.grade({sessionId:snap.sessionId,token:snap.item.token,revision:snap.item.revision,action});
 const row=()=>db.query('select * from reading_state where node_id=?').get(id);
 s.start(child,'reading');
 tick();
 submit(s.focus(id,'reading'),'soon');
 assert.equal(db.reading.laterCount(id),0);
 const snap=s.focus(id,'reading');
 const previous=row();
 tick();
 const next=submit(snap,'later');
 assert.notEqual(next?.item?.id,id);
 assert.deepEqual(tags(),['hold','later']);
 tick();
 const restored=s.undo(snap.item.token);
 assert.equal(restored.item.id,id);
 assert.equal(db.reading.laterCount(id),0);
 assert.deepEqual(tags(),[]);
 for(const key of ['due_at','enabled','reps','interval_ms'])assert.equal(row()[key],previous[key],key);
});
test('第 8、12、16 次进入留存，取消保留稍后到期日，撤销重复触发保留旧标注',async t=>{
 const {db,s,id,tags,grade,tick}=await fixture(t);
 const row=()=>db.query('select * from reading_state where node_id=?').get(id);
 for(let n=1;n<=16;n++){
   const event=grade();
   const held=[8,12,16].includes(n);
   assert.equal(db.reading.laterCount(id),n);
   assert.deepEqual(tags(),held?['hold','later']:n>=8?['later']:[]);
   if(n===16){
     tick();s.undo(event);
     assert.deepEqual(tags(),['later']);
     assert.equal(db.reading.laterCount(id),15);
   }else if(held){
     const due=row().due_at;
     tick();s.setHold(id,false);
     assert.equal(row().due_at,due);
     assert.equal(row().enabled,1);
   }
 }
});
test('仅标注支持撤销、移除及重放，清空历史同时清掉标注',async t=>{
 const {a,b,s,db,id,tags,grade,save,tick}=await fixture(t);
 await save({laterThreshold:1,laterAction:'tag'});
 b.journal.receive(a.journal.captureDirty());
 for(const {nodeId,result} of b.journal.applyPending())if(result.status==='applied')b.s.register(nodeId);
 await b.s.hierarchyChanged();
 const send=()=>{
   const ids=db.query('SELECT event_id FROM study_operations WHERE node_id=? ORDER BY rowid').all(id).map(x=>x.event_id);
   assert.equal(applySyncOps(b.db,collectSyncOps(db,ids)).conflicts.length,0);
 };
 const event=grade();
 send();send();
 assert.deepEqual(tags(b),['later']);
 tick();s.undo(event);send();
 assert.deepEqual(tags(b),[]);
 assert.equal(b.db.reading.laterCount(id),0);
 grade();send();assert.deepEqual(tags(b),['later']);
 tick();s.setCardTag(id,'later',false);send();assert.deepEqual(tags(b),[]);
 grade();send();assert.deepEqual(tags(b),['later']);
 tick();s.clearMemoryHistory(id);
 assert.equal(db.reading.laterCount(id),0);
 assert.deepEqual(tags(),[]);
});
test('文件夹关闭覆盖全局设置，移除覆盖后累计次数仍有效，无效设置不落库',async t=>{
 const {s,root,child,tags,grade,save}=await fixture(t);
 await save({laterThreshold:2,laterFolders:{[root]:{action:'tag'},[child]:{threshold:0}}});
 grade();grade();assert.deepEqual(tags(),[]);
 await save({laterFolders:{[root]:{action:'tag'}}});
 grade();assert.deepEqual(tags(),['later']);
 for(const rule of [{threshold:-1},{threshold:1.5},{action:'delete'}]){
   await assert.rejects(save({laterFolders:{[child]:rule}}));
   assert.deepEqual(s.config().settings.laterFolders,{[root]:{action:'tag'}});
 }
});
