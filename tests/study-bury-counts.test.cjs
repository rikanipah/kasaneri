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

test('复习覆盖索引存在或缺失时，会话、牌组与目录都只计入当前有效卡', async () => {
  const f = await fixture('kasaneri-count-plan-');
  try {
    const { service, repository, deck, now } = f;
    const active = await f.card('刚到期');
    const disabled = await f.card('暂停');
    const buried = await f.card('搁置');
    const future = await f.card('尚未到期');
    service.setEnabled(disabled.id, false);
    service.bury(buried.id, 'cards');
    const setDue = repository.query('UPDATE review_cards SET due_at=? WHERE node_id=?');
    setDue.run(now, active.id);
    setDue.run(now, buried.id);
    setDue.run(now + DAY, future.id);
    for (const indexed of [true, false]) {
      if (!indexed) repository.db.exec('DROP INDEX idx_review_cards_due_cover');
      service.invalidate();
      const snap = service.startDeck(deck.id, 'cards');
      assert.equal(snap.item.id, active.id);
      assert.equal(snap.counts.new, 1);
      assert.equal(service.reviewDeckCounts()['review-deck:default'].new, 1);
      assert.equal(service.folderCounts()[deck.id].new, 1);
      service.stop('cards');
    }
  } finally {
    f.close();
  }
});

test('学习与重学共享最后一个复习名额，先到期者先入队，同刻按卡号决定', async () => {
  const f = await fixture('kasaneri-merged-stages-', { reviewPerDay: 1 });
  try {
    const { service, repository, now } = f;
    const ids = [(await f.card('甲')).id, (await f.card('乙')).id].sort();
    const scope = repository.zones.createContainer('review', '只选此组');
    repository.zones.moveCards('review', ids, scope);
    await service.hierarchyChanged();
    const outside = await f.card('其他牌组');
    function set(id, stage, due) {
      const raw = repository.query('SELECT state FROM review_cards WHERE node_id=?').get(id);
      const state = { ...JSON.parse(raw.state), state: stage, dayLearning: 1, reps: 3,
        stability: 5, difficulty: 5, lastReviewAt: new Date(now - 2 * DAY), dueAt: new Date(due) };
      repository.query('UPDATE review_cards SET stage=?,day_learning=1,due_at=?,state=? WHERE node_id=?')
        .run(stage, due, JSON.stringify(state), id);
    }
    set(outside.id, 3, now - DAY);
    for (const [stage, delta, expected] of [[1, -1, 0], [1, 1, 1], [3, 0, 0], [1, 0, 0]]) {
      set(ids[0], stage, now - 1000 + delta);
      set(ids[1], 4 - stage, now - 1000);
      service.invalidate();
      const snap = service.startDeck(scope, 'cards');
      assert.equal(snap.item.id, ids[expected]);
      assert.equal(snap.counts.learning, 1);
      service.stop('cards');
    }
  } finally {
    f.close();
  }
});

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

test('普通评分复用负载桶，逐次与重算结果一致，撤销后重新读取', async () => {
  const f = await fixture('kasaneri-grade-load-', { loadBalance: true });
  try {
    const { service, now, repository } = f;
    for (let i = 0; i < 8; i++) await f.card('卡片' + i);
    let snap = service.start(null, 'cards');
    const balance = service.scheduling;
    for (const rating of [4, 3, 2, 1, 4]) {
      const prior = balance.counts(now);
      const { id, token, revision, preview } = snap.item;
      snap = service.grade({ sessionId: snap.sessionId, token, revision, rating });
      assert.equal(repository.query('SELECT due_at FROM review_cards WHERE node_id=?').get(id).due_at,
        preview.find(x => x.rating === rating).dueAt);
      assert.equal(balance.counts(now), prior);
      balance.invalidate();
      assert.deepEqual(balance.counts(now), prior);
    }
    const previous = balance.counts(now);
    service.undo(undefined, snap.sessionId);
    const restored = balance.counts(now);
    assert.notEqual(restored, previous);
    balance.invalidate();
    assert.deepEqual(balance.counts(now), restored);
  } finally { f.close(); }
});

test('同库直接写、另一连接提交和评分回滚后都不复用旧负载', async () => {
  const f = await fixture('kasaneri-load-write-', { loadBalance: true });
  try {
    const { service, now, repository } = f;
    const target = await f.card('远期');
    await f.card('本次');
    const balance = service.scheduling;
    const initial = balance.counts(now);
    repository.query('UPDATE review_cards SET stage=2,due_at=? WHERE node_id=?').run(now + DAY, target.id);
    const local = balance.counts(now);
    assert.notEqual(initial, local);
    assert.equal([...local.counts.values()][0].get(1), 1);
    const { DatabaseSync } = require('node:sqlite');
    const peer = new DatabaseSync(join(f.directory, 'library.sqlite'));
    try {
      peer.prepare('UPDATE review_cards SET due_at=? WHERE node_id=?').run(now + 2 * DAY, target.id);
    } finally { peer.close(); }
    const remote = balance.counts(now);
    assert.notEqual(remote, local);
    assert.equal([...remote.counts.values()][0].get(2), 1);
    repository.db.exec("CREATE TEMP TRIGGER reject_grade BEFORE UPDATE OF state ON review_cards BEGIN SELECT RAISE(ABORT,'grade rollback'); END");
    const snap = service.start(null, 'cards');
    const { token, revision } = snap.item;
    const grade = () => service.grade({ sessionId: snap.sessionId, token, revision, rating: 4 });
    const before = balance.counts(now);
    assert.throws(grade, /grade rollback/);
    assert.notEqual(balance.counts(now), before);
    assert.deepEqual(balance.counts(now), remote);
    repository.db.exec('DROP TRIGGER reject_grade');
    grade();
    const actual = balance.counts(now);
    balance.invalidate();
    assert.deepEqual(balance.counts(now), actual);
  } finally { f.close(); }
});


test('负载统计不沿用回滚前在事务内读取的结果', async () => {
  const f = await fixture('kasaneri-load-savepoint-', { loadBalance: true });
  try {
    const { repository, service, now } = f;
    const card = await f.card('回滚');
    const balance = service.scheduling;
    assert.equal(balance.counts(now).counts.size, 0);
    assert.throws(() => repository.transaction(() => {
      repository.query('UPDATE review_cards SET stage=2,due_at=? WHERE node_id=?').run(now + DAY, card.id);
      assert.equal(balance.counts(now).counts.size, 1);
      throw Error('rollback load');
    }), /rollback load/);
    assert.equal(balance.counts(now).counts.size, 0);
  } finally { f.close(); }
});

test('负载统计以当地学习日划分百日窗口，跨日重新计算', async () => {
  const f = await fixture('kasaneri-load-calendar-', { loadBalance: true, dayStartHour: 4 });
  try {
    const { repository, service } = f;
    const ids = [];
    for (let i = 0; i < 6; i++) ids.push((await f.card('时刻' + i)).id);
    for (const month of [2, 9]) {
      const boundary = n => new Date(2026, month, 1 + n, 4, 0, 0, 0).getTime();
      const dates = [boundary(0) - 1, boundary(0), boundary(40) - 1, boundary(40), boundary(100) - 1, boundary(100)];
      dates.forEach((at, i) => repository.query('UPDATE review_cards SET stage=2,due_at=? WHERE node_id=?').run(at, ids[i]));
      const days = at => [...service.scheduling.counts(at).counts.values()][0];
      assert.deepEqual(days(boundary(0)), new Map([[0,1],[39,1],[40,1],[99,1]]));
      assert.deepEqual(days(boundary(1)), new Map([[38,1],[39,1],[98,1],[99,1]]));
    }
  } finally { f.close(); }
});
