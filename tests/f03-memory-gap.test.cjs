const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,rmSync}=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {Repository,StudyService}=require('../dist/storage-test.cjs');
for(const [version,fast,reason,model=version] of [
 [7,null,'missing-fast'],[7,0,'missing-fast'],[7,2,null],[6,null,'history-gap'],
 [7,'2','missing-fast',6],[7,-1,'missing-fast',6],[7,null,'missing-fast',6],[7,2,'history-gap',6],
 [6,null,'missing-fast',7],[7,true,'missing-fast',6],[7,{},'missing-fast',6],[7,[],'missing-fast',6],
]){
 test('记忆统计核对模型来源、缺口与快轨 '+version+' / '+fast+' → '+model,async()=>{
  const dir=mkdtempSync(join(tmpdir(),'model-gap-'));
  const db=new Repository(dir);
  try{
   const now=Date.now()+60000;
   const s=await StudyService.create(db,()=>now);
   if(model===7){
    const config=s.config();
    await s.saveConfig({...config,settings:{...config.settings,fsrsVersion:'FSRS-7',fsrsWeights:[],rescheduleOnChange:false}});
   }
   const parentId=db.create({kind:'folder',title:'目录'}).node.id;
   await s.hierarchyChanged();
   const id=db.create({kind:'cloze',parentId,title:'复习'}).node.id;
   db.save({id,revision:0,content:'问题',answer:'答案'});s.register(id);s.setEnabled(id,true);
   const read=()=>db.query('SELECT * FROM review_cards WHERE node_id=?').get(id);
   const last=now-86400000;
   const state={...JSON.parse(read().state),state:2,reps:3,stability:6,difficulty:5,lastReviewAt:new Date(last),dueAt:new Date(now)};
   if(fast===null)delete state.stabilityFast;else state.stabilityFast=fast;
   db.query('UPDATE review_cards SET algorithm_version=?,state=?,stage=2,stability=6,difficulty=5,last_review_at=?,due_at=? WHERE node_id=?').run('ts-fsrs/6.0.0:FSRS-'+version,JSON.stringify(state),last,now,id);
   s.invalidate();
   const before=read(),info=s.cardInfo({id}),dist=s.statistics({folderId:parentId,span:'all'}).retrievability;
   assert.equal(info.settings.fsrsVersion,'FSRS-'+model);
   assert.equal(info.memoryGap,reason);
   if(reason==='history-gap')assert.equal(s.rescheduleCards(null),0);
   if(reason==='missing-fast'){
    assert.equal(info.retrievability,null);assert.deepEqual(info.curve,[]);
    assert.equal(dist.total,0);assert.equal(dist.unavailable,1);assert.deepEqual(dist.bins,{});
    assert.equal(s.rescheduleCards(null),0);
   }else{
    assert.equal(dist.total,1);assert.equal(info.curve.length,81);assert.ok(info.retrievability>0);
   }
   assert.deepEqual(read(),before);
   if(fast===true){
    db.query('UPDATE review_cards SET state=?,scheduled_days=0 WHERE node_id=?').run('{"finalIntervalDays":',id);
    s.invalidate();
    db.query('UPDATE review_cards SET stability=6,last_review_at=? WHERE node_id=?').run(last,id);
    const broken=s.statistics({folderId:parentId,span:'all'}).retrievability;
    assert.equal(broken.total,0);assert.equal(broken.unavailable,1);
   }
  }finally{db.close();rmSync(dir,{recursive:true,force:true})}
 });
}
