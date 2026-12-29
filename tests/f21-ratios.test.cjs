/** 统计窗口按学习日闭开区间，核对筛选复习、无耗时与真实零耗时。 */
const {test}=require('node:test'),assert=require('node:assert/strict');
const {mkdtempSync,rmSync}=require('node:fs'),{tmpdir}=require('node:os'),{join}=require('node:path');
const {Repository,StudyService}=require('../dist/storage-test.cjs');

async function fixture(t){
 const root=mkdtempSync(join(tmpdir(),'ratio-')),db=new Repository(root);
 t.after(()=>{db.close();rmSync(root,{recursive:true,force:true})});
 const start=+Date.UTC(2026,0,5,4),now=start+10000;
 const s=await StudyService.create(db,()=>now);
 const parentId=db.create({kind:'folder',title:'组'}).node.id;
 await s.hierarchyChanged();
 const id=db.create({kind:'cloze',parentId,title:'题'}).node.id;
 db.save({id,revision:0,content:'一',answer:'二'});s.register(id);s.setEnabled(id,true);
 const insert=db.query("INSERT INTO review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details,undone_at) VALUES(?,?,?,?,?,?,'{}',?,?)");
 let n=0;
 function add(rating,state,ivl,details,at=start,undone=null){
 insert.run('evt'+(++n),id,at,rating,details.anki?'anki:historical':'ts-fsrs/6.0.0:FSRS-6',JSON.stringify({state,scheduledDays:ivl}),JSON.stringify(details),undone);
 }
 return {start,add,info:()=>s.cardInfo({id}),stage:()=>db.query("SELECT before_stage FROM review_log ORDER BY event_id").all().map(r=>r.before_stage),read:scoped=>s.statistics({span:'all',folderId:scoped?parentId:undefined})};
}
test('筛选评价独立分组，与总量和耗时守恒，排除撤销与非评价',async t=>{
 const {start,add,read}=await fixture(t);
 add(1,3,0,{durationMs:0});
 add(4,1,1,{durationMs:150});
 add(3,2,2,{durationMs:200});
 add(3,2,21,{durationMs:300});
 add(1,null,0,{anki:{type:3,factor:2500,lastIvl:7,time:400}});
 add(3,null,0,{anki:{type:3,factor:0,lastIvl:7,time:100}});
 add(4,null,0,{anki:{type:4,lastIvl:7,time:100}});
 add(4,null,0,{anki:{type:5,lastIvl:7,time:100}});
 add(1,2,8,{durationMs:999},start,start+1);
 for(const scoped of [false,true]){
 const stats=read(scoped),group=stats.answerButtons.allTime;
 assert.deepEqual(group.filtered,[1,0,0,0]);
 assert.deepEqual(group.learning,[1,0,0,1]);
 assert.deepEqual(group.durationMs,{learning:150,young:200,mature:300,filtered:400});
 assert.equal(stats.todayDetail.answerCount,5);
 assert.equal(stats.todayDetail.answerMillis,1050);
 assert.equal(stats.todayDetail.filteredCount,1);
 // 五次有效评价均在日切整点，复习图的次数与耗时归前日，日历与留存仍归当日。
 assert.deepEqual(stats.reviews.count,{'-1':{filtered:1,learn:1,relearn:1,young:1,mature:1}});
 assert.deepEqual(stats.reviews.time,{'-1':{filtered:400,learn:150,relearn:0,young:200,mature:300}});
 assert.equal(stats.calendar['2026-01-05'],5);
 assert.deepEqual(stats.trueRetention.today,{youngPassed:2,youngFailed:1,maturePassed:1,matureFailed:0});
 }
});
test('缺时不伪造零，零耗时保留，跨年近七日与近三十日按四点日切',async t=>{
 const {start,add,read}=await fixture(t);
 const daysAgo=n=>+Date.UTC(2026,0,5-n,4);
 add(1,2,2,{durationMs:0});
 add(3,2,24,{});
 add(2,2,1,{durationMs:0},start-1);
 for(const n of [6,29]){
 add(3,2,1,{durationMs:0},daysAgo(n));
 add(3,2,1,{durationMs:0},daysAgo(n)-1);
 }
 const stats=read(true),group=stats.answerButtons.oneMonth;
 assert.equal(stats.todayDetail.missingTime,true);
 assert.equal(group.durationMs.young,0);
 assert.equal(group.durationMs.mature,null);
 assert.equal(stats.trueRetention.today.youngPassed,0);
 assert.equal(stats.trueRetention.yesterday.youngPassed,1);
 assert.equal(stats.trueRetention.week.youngPassed,2);
 assert.equal(stats.trueRetention.month.youngPassed,4);
 assert.equal(stats.trueRetention.allTime.youngPassed,5);
});
test('布尔值不是耗时，合法长耗时不截断',async t=>{
 const {add,read}=await fixture(t);
 add(1,2,1,{durationMs:false});
 add(1,2,24,{durationMs:true});
 add(2,1,0,{durationMs:3700001});
 add(3,null,0,{anki:{type:3,factor:100,time:false}});
 const stats=read(true);
 assert.deepEqual(stats.answerButtons.allTime.durationMs,{learning:3700001,young:null,mature:null,filtered:null});
 assert.equal(stats.todayDetail.answerMillis,3700001);
});

test('Anki 卡片耗时回退，缺时不冲掉同桶有效记录，零毫秒参与平均',async t=>{
 const {add,read,info,stage}=await fixture(t);
 add(3,null,0,{anki:{type:1,lastIvl:2,time:1500},durationMs:null});
 add(3,2,2,{});
 add(3,2,2,{durationMs:0});
 assert.deepEqual(stage(),[2,2,2]);
 assert.equal(info().totalSeconds,1.5);
 assert.equal(info().averageSeconds,0.75);
 for(const scoped of [true,false]){
  const stats=read(scoped);
  assert.equal(stats.todayDetail.missingCount,1);
  assert.equal(stats.todayDetail.answerMillis,1500);
  assert.equal(stats.answerButtons.allTime.durationMs.young,1500);
  assert.equal(stats.reviews.time[-1].missingCount,1);
 }
});
