const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync}=require('node:fs'),os=require('node:os');
const {join}=require('node:path');
const {Repository,StudyService,DEFAULT_SETTINGS,normalizeSettings}=require('../dist/storage-test.cjs');
// 单测里关掉目录分散，保证队列顺序可预期（同 study.test.cjs 的口径）
DEFAULT_SETTINGS.directoryDispersion=false;
const parent=os.tmpdir();
const DAY=86400000;
function studyDayAt(ts,dayStartHour,offsetDays){
 const d=new Date(ts);
 if(d.getUTCHours()<dayStartHour)d.setUTCDate(d.getUTCDate()-1);
 d.setUTCHours(dayStartHour,0,0,0);
 d.setUTCDate(d.getUTCDate()+offsetDays);
 return d.getTime();
}
function repo(){return new Repository(mkdtempSync(join(parent,'reading-initial-')));}
function reading(service,snapshot,action){return service.grade({sessionId:snapshot.sessionId,token:snapshot.item.token,revision:snapshot.item.revision,action});}

test('首次阅读间隔可以填 0，其余取值与边界不变',()=>{
 assert.equal(DEFAULT_SETTINGS.readingInitialDays,1,'默认值不动，只是允许填 0');
 assert.equal(normalizeSettings({...DEFAULT_SETTINGS,readingInitialDays:0}).readingInitialDays,0);
 assert.equal(normalizeSettings({...DEFAULT_SETTINGS,readingInitialDays:0.5}).readingInitialDays,0.5);
 assert.equal(normalizeSettings({...DEFAULT_SETTINGS,readingInitialDays:3650}).readingInitialDays,3650);
 assert.throws(()=>normalizeSettings({...DEFAULT_SETTINGS,readingInitialDays:-1}),/超出范围/);
 assert.throws(()=>normalizeSettings({...DEFAULT_SETTINGS,readingInitialDays:3651}),/超出范围/);
});

test('0 天：读完第一次当天回到待办，第二次起从 1 天开始增长',async()=>{
 let clock=Date.now()+60000;
 const db=repo();
 try{
  const service=await StudyService.create(db,()=>clock);
  const config=service.config();
  await service.saveConfig({settings:{...config.settings,readingInitialDays:0},shortcuts:config.shortcuts});
  const deck=db.create({kind:'folder',title:'牌组'}).node;
  await service.hierarchyChanged();
  const node=db.create({kind:'material',title:'提取',parentId:deck.id}).node;
  db.save({id:node.id,revision:0,content:'正文',answer:''});
  service.register(node.id);
  const first=service.startDeck(deck.id,'reading');
  assert.equal(first.item.id,node.id,'新建的提取本来就已经到期');
  reading(service,first,'read');
  const after1=db.query('SELECT due_at,interval_ms,reps FROM reading_state WHERE node_id=?').get(node.id);
  assert.equal(after1.reps,1);
  assert.equal(after1.interval_ms,0,'0 天 = 首读不隔夜，间隔 0');
  assert.equal(after1.due_at,clock,'当天立刻回到待办');

  // 第二次读：间隔不能被 0 乘死，从 1 天起按优先级增长因子算
  service.stop();
  const again=service.startDeck(deck.id,'reading');
  assert.equal(again.item.id,node.id,'当天还能再读到同一张');
  reading(service,again,'read');
  const after2=db.query('SELECT due_at,interval_ms,reps FROM reading_state WHERE node_id=?').get(node.id);
  assert.equal(after2.reps,2);
  assert.ok(after2.interval_ms>DAY,`第二次间隔应大于 1 天，实际 ${after2.interval_ms}`);
  assert.ok(after2.interval_ms<=DAY*1.5,`第二次间隔应不超过 1.5 天，实际 ${after2.interval_ms}`);
  assert.equal(after2.due_at,studyDayAt(clock,4,Math.max(1,Math.round(after2.interval_ms/DAY))),'>=1 天对齐到学习日边界');
 }finally{db.close();}
});

test('设置成 1 天以上时仍是「读完隔 N 天再回来」',async()=>{
 let clock=Date.now()+60000;
 const db=repo();
 try{
  const service=await StudyService.create(db,()=>clock);
  const config=service.config();
  await service.saveConfig({settings:{...config.settings,readingInitialDays:2},shortcuts:config.shortcuts});
  const deck=db.create({kind:'folder',title:'牌组'}).node;
  await service.hierarchyChanged();
  const node=db.create({kind:'material',title:'提取',parentId:deck.id}).node;
  db.save({id:node.id,revision:0,content:'正文',answer:''});
  service.register(node.id);
  const snap=service.startDeck(deck.id,'reading');
  reading(service,snap,'read');
  const row=db.query('SELECT due_at,interval_ms FROM reading_state WHERE node_id=?').get(node.id);
  assert.equal(row.interval_ms,2*DAY);
  assert.equal(row.due_at,studyDayAt(clock,4,2),'2 天间隔对齐到第 2 个学习日边界');
 }finally{db.close();}
});
