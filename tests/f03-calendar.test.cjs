/** 已学快照先核对原时区公历日，再解析为时间戳。 */
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,rmSync}=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {Repository,StudyService,normalizeSettings}=require('../dist/storage-test.cjs');

test('学习日过滤、卡片详情和改参数重排不接受顺延的日历日期',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'memory-calendar-'));
  const db=new Repository(dir);
  try{
    const now=Date.parse('2026-12-15T04:00:00.000Z');
    const s=await StudyService.create(db,()=>now);
    const parentId=db.create({kind:'folder',title:'目录'}).node.id;
    await s.hierarchyChanged();
    const id=db.create({kind:'cloze',parentId,title:'复习'}).node.id;
    db.save({id,revision:0,content:'问题',answer:'答案'});
    s.register(id);s.setEnabled(id,true);s.invalidate();
    const read=()=>db.query('SELECT * FROM review_cards WHERE node_id=?').get(id);
    const fresh=JSON.parse(read().state);
    const insert=db.query("INSERT INTO review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details) VALUES(?,?,?,3,'ts-fsrs/6.0.0:FSRS-6',?,?,'{}')");
    const good='2024-02-29T23:57:01.000-05:00';
    const dates=[
      ['2027-02-30T04:00:00.000Z',false],['2027-02-29T04:00:00+08:00',false],
      ['2100-02-29',false],['2026-04-31 04:00:00',false],['2026-02-29',false],
      ['2024-02-29T00:10:00+14:00',true],[good,true],['2000-02-29',true],
      ['2026-03-04T12:00:00-05:00',true],['2026-11-03 09:30:00',true],
      ['2026-06-30T00:00:00.123Z',true],[Date.parse(good),true]
    ];
    for(const [value,valid] of dates){
      if(typeof value==='string'){
        const day=value.slice(0,10);
        assert.equal(normalizeSettings({ignoreRevlogsBefore:day}).ignoreRevlogsBefore,valid?day:'');
      }
      for(const field of ['dueAt','lastReviewAt']){
        const state={...fresh,state:2,reps:1,stability:8,difficulty:5,lastReviewAt:good,dueAt:'2027-05-21T00:00:00Z',[field]:value};
        const json=JSON.stringify(state), label=field+' '+value;
        db.query('DELETE FROM review_log WHERE node_id=?').run(id);
        insert.run('event',id,new Date(state.lastReviewAt).getTime(),JSON.stringify(fresh),json);
        db.query('UPDATE review_cards SET state=?,stage=2,due_at=123 WHERE node_id=?').run(json,id);
        s.invalidate();
        const before=read(),info=s.cardInfo({id});
        assert.equal(info.memoryGap,valid?null:'history-gap',label);
        assert.equal(info.curve.length,valid?81:0,label);
        assert.equal(s.rescheduleCards(null),valid?1:0,label);
        if(!valid)assert.deepEqual(read(),before,label);
      }
    }
  }finally{db.close();rmSync(dir,{recursive:true,force:true});}
});
