const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,rmSync}=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {Repository,StudyService}=require('../dist/storage-test.cjs');

const DAY=86400000;

async function fixture(prefix,configure){
  const directory=mkdtempSync(join(tmpdir(),prefix));
  const now=new Date(2026,11,1,10,0).getTime();
  const repository=new Repository(directory);
  const service=await StudyService.create(repository,()=>now);
  const config=service.config();
  await service.saveConfig({settings:{...config.settings,dayStartHour:4,...configure},shortcuts:config.shortcuts});
  const deck=repository.create({kind:'folder',title:'Deck'}).node;
  await service.hierarchyChanged();
  const card=async(title='Question')=>{
    const node=repository.create({kind:'cloze',parentId:deck.id,title}).node;
    repository.save({id:node.id,revision:0,content:title,answer:'Answer'});
    service.register(node.id);service.setEnabled(node.id,true);
    return node;
  };
  const material=async(title='Material')=>{
    const node=repository.create({kind:'material',parentId:deck.id,title}).node;
    repository.save({id:node.id,revision:0,content:title,answer:''});
    service.register(node.id);service.setEnabled(node.id,true);
    return node;
  };
  return {directory,now,repository,service,deck,card,material,close(){
    repository.close();rmSync(directory,{recursive:true,force:true});
  }};
}

test('取消搁置后卡片立刻回到队列，不需要等到下一个日切点',async()=>{
  const f=await fixture('kasaneri-unbury-');
  try{
    const card=await f.card();
    const started=f.service.startDeck(f.deck.id,'cards');
    assert.equal(started.item.id,card.id);
    f.service.bury(card.id);
    assert.equal(f.service.refresh('cards').item,null,'搁置后立刻出局');
    assert.ok(f.repository.query('SELECT buried_until FROM review_cards WHERE node_id=?').get(card.id).buried_until>f.now);
    f.service.unbury(card.id);
    assert.equal(f.repository.query('SELECT buried_until FROM review_cards WHERE node_id=?').get(card.id).buried_until,0);
    assert.equal(f.repository.query('SELECT buried_until FROM reading_state WHERE node_id=?').get(card.id).buried_until,0);
    assert.equal(f.service.refresh('cards').item.id,card.id,'取消搁置后立刻回到队列');
  }finally{f.close();}
});

test('复习一张被搁置的卡会顺手清掉搁置时间',async()=>{
  const f=await fixture('kasaneri-grade-buried-');
  try{
    const card=await f.card();
    const started=f.service.startDeck(f.deck.id,'cards');
    f.repository.query("INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?,'buried')").run(card.id);
    f.repository.query('UPDATE review_cards SET buried_until=? WHERE node_id=?').run(f.now+DAY,card.id);
    f.repository.query('UPDATE reading_state SET buried_until=? WHERE node_id=?').run(f.now+DAY,card.id);
    f.service.grade({sessionId:started.sessionId,token:started.item.token,revision:started.item.revision,rating:3});
    assert.equal(f.repository.query('SELECT buried_until FROM review_cards WHERE node_id=?').get(card.id).buried_until,0);
    assert.equal(f.repository.query('SELECT buried_until FROM reading_state WHERE node_id=?').get(card.id).buried_until,0);
  }finally{f.close();}
});

test('待办读完一张被搁置的卡同样清掉搁置时间',async()=>{
  const f=await fixture('kasaneri-reading-buried-');
  try{
    const note=await f.material();
    const started=f.service.startDeck(f.deck.id,'reading');
    assert.equal(started.item.id,note.id);
    f.repository.query("INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?,'buried')").run(note.id);
    f.repository.query('UPDATE reading_state SET buried_until=? WHERE node_id=?').run(f.now+DAY,note.id);
    f.service.grade({sessionId:started.sessionId,token:started.item.token,revision:started.item.revision,action:'read'});
    assert.equal(f.repository.query('SELECT buried_until FROM reading_state WHERE node_id=?').get(note.id).buried_until,0);
    assert.equal(f.repository.query('SELECT buried_until FROM review_cards WHERE node_id=?').get(note.id)?.buried_until??0,0);
  }finally{f.close();}
});

test('另一个模式里搁置的卡也要从当前会话队列里消失',async()=>{
  const f=await fixture('kasaneri-bury-cross-mode-');
  try{
    const note=await f.material();
    const started=f.service.startDeck(f.deck.id,'reading');
    assert.equal(started.item.id,note.id);
    f.service.bury(note.id,'cards');
    assert.equal(f.service.refresh('reading').item,null,'另一个模式搁置后本模式不能再出这张卡');
  }finally{f.close();}
});

test('学习卡计数与真正能出队的卡片一致：跨日学习不在未来 24–48 小时内凑数',async()=>{
  const f=await fixture('kasaneri-learning-counts-');
  try{
    const interday=await f.card('跨日学习');
    const ahead=await f.card('当天学习');
    const state=JSON.parse(f.repository.query('SELECT state FROM review_cards WHERE node_id=?').get(ahead.id).state);
    // 跨日学习：还没到点（+30 小时），今天出不来
    f.repository.query('UPDATE review_cards SET stage=1,day_learning=1,due_at=?,state=? WHERE node_id=?')
      .run(f.now+30*3600000,JSON.stringify({...state,state:1,dayLearning:1,reps:1,lastReviewAt:new Date(f.now-60000).toISOString()}),interday.id);
    // 当天学习：5 分钟后到期，在学习提前量内，可以提前出
    f.repository.query('UPDATE review_cards SET stage=1,day_learning=0,due_at=?,state=? WHERE node_id=?')
      .run(f.now+5*60000,JSON.stringify({...state,state:1,dayLearning:0,reps:1,lastReviewAt:new Date(f.now-60000).toISOString()}),ahead.id);
    f.service.invalidate();
    const counts=f.service.counts()[f.deck.id];
    assert.equal(counts.learning,1,'只算真正能出的那一张');
    const snapshot=f.service.startDeck(f.deck.id,'cards');
    assert.equal(snapshot.item.id,ahead.id);
    assert.equal(snapshot.counts.learning,1);
    assert.equal(snapshot.counts.new,0);
    assert.equal(snapshot.counts.review,0);
  }finally{f.close();}
});

test('跨日学习扣的是复习额度，同一天不会反复出卡',async()=>{
  const f=await fixture('kasaneri-interday-quota-',{reviewPerDay:1,learnAheadMinutes:20});
  try{
    const interday=await f.card('跨日学习');
    const review=await f.card('复习卡');
    const state=JSON.parse(f.repository.query('SELECT state FROM review_cards WHERE node_id=?').get(review.id).state);
    f.repository.query('UPDATE review_cards SET stage=1,day_learning=1,due_at=?,state=? WHERE node_id=?')
      .run(f.now-1000,JSON.stringify({...state,state:1,dayLearning:1,reps:1,lastReviewAt:new Date(f.now-3600000).toISOString()}),interday.id);
    f.repository.query('UPDATE review_cards SET stage=2,day_learning=0,due_at=?,state=? WHERE node_id=?')
      .run(f.now-1000,JSON.stringify({...state,state:2,dayLearning:0,reps:3,stability:5,difficulty:5,
        lastReviewAt:new Date(f.now-5*DAY).toISOString()}),review.id);
    f.service.invalidate();
    const started=f.service.startDeck(f.deck.id,'cards');
    assert.equal(started.item.id,interday.id,'学习卡先出');
    f.service.grade({sessionId:started.sessionId,token:started.item.token,revision:started.item.revision,rating:3});
    // 到期的复习卡还在（原始计数 1），但今天唯一的那份额度已经被跨日学习用掉。
    assert.equal(f.service.counts()[f.deck.id].review,1);
    assert.equal(f.service.reviewDeckCounts()['review-deck:default'].review,0,'跨日学习要扣复习额度');
  }finally{f.close();}
});
