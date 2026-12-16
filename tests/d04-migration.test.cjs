/** 旧格式队列操作没有 operation 字段，迁移只能采用与事实、当前排程一致的证据。 */
const {test}=require('node:test'),assert=require('node:assert/strict');
const {mkdtempSync,rmSync}=require('node:fs'),{tmpdir}=require('node:os'),{join}=require('node:path');
const {Repository,StudyService,migrateTodoAlgorithmV48,collectSyncIds,collectSyncOps,applySyncOps}=require('../dist/storage-test.cjs');
test('旧停推迁移验证原始操作与真实排程，隔离缺失、损坏和冲突，重放不覆盖恢复结果',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'old-hold-'));
 let db=new Repository(dir),now=Date.now()+1000;
 t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true})});
 let s=await StudyService.create(db,()=>now);
 const parentId=db.create({kind:'folder',title:'合成'}).node.id;
 await s.hierarchyChanged();
 function make(title,kind='topic'){
  const id=db.create({parentId,kind,title}).node.id;s.register(id);now+=1000;return id;
 }
 const grade=(id,action)=>{
  s.startDeck(parentId,'reading');const {sessionId,item}=s.focus(id,'reading');
  s.grade({sessionId,token:item.token,revision:item.revision,action});s.stop('reading');now+=1000;
 };
 const stop=make('读后关闭'),pause=make('暂停关闭','cloze'),hold=make('留存暂停','cloze'),review=make('复习','cloze'),
 complete=make('已完成'),active=make('待办'),unclear=make('无证据'),broken=make('损坏'),changed=make('日期冲突'),
 missing=make('无来源留存'),already=make('已完成留存'),conflict=make('双开留存','cloze');
 grade(stop,'read');s.setPushEnabled(stop,false);
 for(const id of [pause,hold]){s.setEnabled(id,true);s.setEnabled(id,false)}
 s.setPushEnabled(pause,false);s.setHold(hold,true);s.setEnabled(review,true);
 grade(complete,'dismiss');grade(already,'dismiss');s.setHold(already,true);
 s.setPushEnabled(broken,false);s.setPushEnabled(changed,false);
 s.setEnabled(conflict,true);s.setHold(conflict,true);
 db.query("UPDATE study_operations SET after_state=json_object('schedule',json_extract(after_state,'$.schedule'),'details',?) WHERE kind='schedule'").run('{"action":"queue"}');
 db.query('UPDATE reading_state SET enabled=0 WHERE node_id IN (?,?)').run(unclear,missing);
 db.query("INSERT INTO node_tags(node_id,tag) VALUES(?,'hold')").run(missing);
 db.query("UPDATE study_operations SET before_state=json_set(before_state,'$.reading.enabled',1) WHERE node_id=? AND rowid=(SELECT max(rowid) FROM study_operations WHERE node_id=?)").run(conflict,conflict);
 db.query("UPDATE study_operations SET after_state='bad' WHERE node_id=?").run(broken);
 db.query('UPDATE reading_state SET due_at=due_at+1 WHERE node_id=?').run(changed);
 const raw=()=>['study_operations','reading_log','review_log'].map(table=>JSON.stringify(db.query('SELECT * FROM '+table+' ORDER BY rowid').all()));
 const old=raw(),ops=collectSyncOps(db,collectSyncIds(db,true).filter(id=>id===db.query("SELECT event_id FROM study_operations WHERE node_id=? AND kind='schedule'").get(stop).event_id));
 assert.equal(ops.length,1);
 const ledger=id=>db.getSetting('holdUpgradeItem:'+id);
 assert.throws(()=>db.transaction(()=>{migrateTodoAlgorithmV48(db,now);assert.equal(ledger(stop).status,'stop');throw Error('cut')}),/cut/);
 assert.equal(ledger(stop),null);assert.equal(s.nodeState(stop).hold,false);assert.deepEqual(raw(),old);
 assert.equal(migrateTodoAlgorithmV48(db,now),true);
 db.close();db=new Repository(dir);s=await StudyService.create(db,()=>now);
 assert.equal(migrateTodoAlgorithmV48(db,now+86400000),false);assert.deepEqual(raw(),old);
 for(const [id,status] of [[stop,'stop'],[pause,'stop'],[hold,'todo'],[already,'completed'],[changed,'conflict'],[unclear,'missing'],[missing,'missing'],[broken,'invalid'],[conflict,'conflict']])
  assert.equal(ledger(id)?.status,status,db.getNode(id).title);
 for(const id of [pause,hold])assert.equal(db.getSetting('todoOrigin:'+id).paused,true);
 for(const id of [missing,conflict])assert.throws(()=>s.setHold(id,false),/缺失或冲突/);
 for(const id of [unclear,broken,changed,active,complete,review])assert.equal(s.nodeState(id).hold,false);
 assert.ok(s.nodeState(review).reviewEnabled);assert.ok(s.nodeState(complete).dismissed);
 for(const id of [stop,pause,hold,already]){
  assert.ok(s.nodeState(id).hold);s.setHold(id,false);
  assert.equal(s.nodeState(id).pushEnabled,id!==already);
 }
 assert.equal(applySyncOps(db,ops).applied,0);assert.ok(s.nodeState(stop).pushEnabled);
 assert.equal(migrateTodoAlgorithmV48(db,now),false);assert.equal(s.nodeState(stop).hold,false);
});
