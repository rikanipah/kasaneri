const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,rmSync}=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {Repository,StudyService}=require('../dist/storage-test.cjs');

for(const mode of ['valid','rating','middle-stage','stage','negative','over-ten','broken-current','broken-before','broken-after','broken-details','bad-due','bad-due-object','bad-last','bad-array','bad-boolean','bad-event-date','numeric-date']){
 test('复习历史快照合法性与详情容错 '+mode,async()=>{
  const dir=mkdtempSync(join(tmpdir(),'memory-check-'));
  const db=new Repository(dir);
  try{
   let now=Date.now()+60000;
   const s=await StudyService.create(db,()=>now);
   const parentId=db.create({kind:'folder',title:'目录'}).node.id;
   await s.hierarchyChanged();
   const id=db.create({kind:'cloze',parentId,title:'复习'}).node.id;
   db.save({id,revision:0,content:'问题',answer:'答案'});s.register(id);s.setEnabled(id,true);s.invalidate();
   const grade=()=>{
    const {sessionId,item}=s.start(null,'cards');
    s.grade({sessionId,token:item.token,revision:item.revision,rating:4});
    s.stop();
   };
   grade();
   const read=()=>db.query('SELECT * FROM review_cards WHERE node_id=?').get(id);
   const modify=raw=>JSON.stringify({...JSON.parse(raw),...(mode==='negative'?{difficulty:-1}:mode==='over-ten'?{difficulty:11}:{state:99})});
   if(mode==='middle-stage'){now+=100*86400000;s.invalidate();grade();}
   const rows=db.query('SELECT * FROM review_log WHERE node_id=? ORDER BY reviewed_at').all(id);
   if(mode==='rating')db.query('UPDATE review_log SET rating=2.5 WHERE node_id=?').run(id);
   if(['middle-stage','stage','negative','over-ten'].includes(mode)){
    db.query('UPDATE review_log SET after_state=? WHERE event_id=?').run(modify(rows[0].after_state),rows[0].event_id);
    if(mode==='middle-stage')db.query('UPDATE review_log SET before_state=? WHERE event_id=?').run(modify(rows[1].before_state),rows[1].event_id);
    else db.query('UPDATE review_cards SET state=? WHERE node_id=?').run(modify(read().state),id);
   }
   if(mode.startsWith('bad-')||mode==='numeric-date'){
    const state=JSON.parse(read().state);
    const invalid={toString:0};
    if(mode==='bad-due')state.dueAt='not-a-date';
    if(mode==='bad-due-object')state.dueAt=invalid;
    if(mode==='bad-last')state.lastReviewAt=invalid;
    if(mode==='bad-array')state.dueAt=[state.dueAt];
    if(mode==='bad-boolean')state.dueAt=true;
    if(mode==='numeric-date'){
      state.dueAt=Date.parse(state.dueAt);
      state.lastReviewAt=Date.parse(state.lastReviewAt);
    }
    if(mode==='bad-event-date'){
      const previous=JSON.parse(rows[0].before_state);
      previous.lastReviewAt=invalid;
      db.query('UPDATE review_log SET before_state=? WHERE node_id=?').run(JSON.stringify(previous),id);
    }
    db.query('UPDATE review_cards SET state=? WHERE node_id=?').run(JSON.stringify(state),id);
   }
   if(mode==='broken-current')db.query("UPDATE review_cards SET state='{' WHERE node_id=?").run(id);
   if(mode==='broken-before')db.query("UPDATE review_log SET before_state='{' WHERE node_id=?").run(id);
   if(mode==='broken-after')db.query("UPDATE review_log SET after_state='{' WHERE node_id=?").run(id);
   if(mode==='broken-details')db.query("UPDATE review_log SET details='{' WHERE node_id=?").run(id);
   db.query('UPDATE review_cards SET due_at=123 WHERE node_id=?').run(id);
   s.invalidate();
   const before=read(), info=s.cardInfo({id});
   const valid=mode==='valid'||mode==='broken-details'||mode==='numeric-date';
   assert.equal(info.memoryGap,valid?null:'history-gap');
   assert.equal(info.reviewCount,rows.length);
   if(['broken-current','stage','negative','over-ten','bad-due','bad-due-object','bad-last','bad-array','bad-boolean'].includes(mode)){
    assert.deepEqual(info.curve,[]);assert.equal(info.retrievability,null);
   }
   assert.equal(s.rescheduleCards(null),valid?1:0);
   if(!valid)assert.deepEqual(read(),before);
  }finally{db.close();rmSync(dir,{recursive:true,force:true});}
 });
}
