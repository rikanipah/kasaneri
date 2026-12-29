const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { openLibraryV48, StudyService } = require('../dist/storage-test.cjs');

async function setup(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'f08-workload-'));
  const now = Date.UTC(2032, 2, 13, 3, 58);
  const { repository: db } = await openLibraryV48(join(dir, 'db'), join(dir, 'backup'), now);
  t.after(() => { db.close(); rmSync(dir, { recursive:true, force:true }); });
  const s = await StudyService.create(db, () => now);
  const cfg = s.config();
  await s.saveConfig({ ...cfg, settings: { ...cfg.settings, fsrsVersion: 'FSRS-6', fsrsWeights: [],
    loadBalance: false, reviewFuzz: false, dayStartHour: 4, rescheduleOnChange: false, ...overrides } });
  const parentId = db.create({ kind:'folder', title:'测试' }).node.id;
  const a = db.zones.createContainer('review','甲');
  const b = db.zones.createContainer('review','乙',a);
  const c = db.zones.createContainer('review','丙',b);
  await s.hierarchyChanged();
  await s.saveDeckConfig({folderId:b, overrides:{fsrsVersion:'FSRS-6',fsrsWeights:[]}});
  const make = (deck = a, due = now) => {
    const id = db.create({kind:'cloze',parentId,title:'卡',content:'问题',answer:'答案'}).node.id;
    s.register(id);
    s.setEnabled(id,true);
    db.zones.moveCards('review',[id],deck);
    db.query('UPDATE review_cards SET due_at=? WHERE node_id=?').run(due,id);
    s.invalidate();
    return id;
  };
  const read = id => db.query('SELECT * FROM review_cards WHERE node_id=?').get(id);
  const snapshot = () => JSON.stringify([s.config(),s.deckConfig(b),db.query('SELECT * FROM review_cards ORDER BY node_id').all(),
    db.query('SELECT * FROM review_log ORDER BY event_id').all(),db.query('SELECT total_changes() AS changes').get()]);
  return { now, s, db, a, b, c, make, read, snapshot };
}

test('F08 含今天的UTC 30 学习日，日切前后、搁置及上界，模拟不改库', async t => {
  const old = process.env.TZ;
  process.env.TZ = 'America/New_York';
  t.after(()=> { if (old === undefined) delete process.env.TZ; else process.env.TZ = old; });
  const { s, db, a, now, make, snapshot } = await setup(t, {maximumInterval:1});
  const cut = i => Date.UTC(2032,2,12+i,4);
  assert.ok(cut(1)>now && cut(1)-now<180000);
  make(a,cut(1)-1);
  make(a,cut(1));
  make(a,cut(30)-1);
  make(a,cut(30));
  db.query('UPDATE review_cards SET buried_until=? WHERE node_id=?').run(cut(5),make());
  const before = snapshot();
  const r = await s.simulateWorkload(a);
  assert.equal(r.simulated,5);
  assert.equal(r.results.length,3);
  for (const scenario of r.results) {
    assert.deepEqual(scenario.daily, Array.from({length:30},(_,d)=>1+(d>=1)+(d>=5)+(d>=29)));
    assert.equal(scenario.total,85);
    assert.equal(scenario.peak,4);
  }
  assert.deepEqual(await s.simulateWorkload(a),r);
  assert.equal(snapshot(),before);
});

test('F08 层级共享抽样，缺历史、旧配置及坏状态不伪造数量', async t => {
  const { s, db, a, b, c, now, make, read, snapshot } = await setup(t);
  const log = (id, before, after) => db.query("INSERT INTO review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details) VALUES(?,?,?,3,'ts-fsrs/6.0.0:FSRS-6',?,?,'{}')")
    .run('review-'+id,id,now-86400000,before,after);
  const mature = (id, version, fast) => {
    const before = read(id).state;
    const after = JSON.stringify({...JSON.parse(before),state:2,reps:1,stability:8,stabilityFast:fast,difficulty:4,
      lastReviewAt:new Date(now-86400000),dueAt:new Date(now)});
    db.query('UPDATE review_cards SET stage=2,algorithm_version=?,state=? WHERE node_id=?')
      .run('ts-fsrs/6.0.0:FSRS-'+version,after,id);
    return {before,after};
  };
  mature(make(a),6);
  mature(make(c),6);
  db.query("UPDATE review_cards SET state='{}' WHERE node_id=?").run(make(c));
  const unavailable = await s.simulateWorkload(a);
  assert.deepEqual(unavailable.results,[]);
  assert.deepEqual(unavailable.skipped,{historyGap:2,missingFast:0,invalidState:1,modelError:0});
  const id = make(a);
  const { before,after } = mature(id,6);
  log(id,before,after);
  make(c);
  const snapshotBefore = snapshot();
  const mixed = await s.simulateWorkload(a);
  assert.equal(mixed.simulated,2);
  assert.deepEqual(mixed.models.map(x=>[x.version,x.simulated,x.historyCount,x.sampling]),[
    ['FSRS-6',2,1,{deck:0,model:2,good:0}]]);
  const profiles=s.pool.getProfiles(), resolve=profiles.resolve;
  try {
    profiles.resolve=id=>id===c ? {...resolve.call(profiles,id),fsrsVersion:'unsupported'} : resolve.call(profiles,id);
    const skipped=await s.simulateWorkload(b);
    assert.deepEqual(skipped.models,[]);
    assert.equal(skipped.simulated,0);
    assert.equal(skipped.skipped.modelError,3);
  } finally {profiles.resolve=resolve}
  assert.equal(snapshot(),snapshotBefore);
});

for (const version of ['FSRS-6']) {
  test('F08 '+version+' 自定义向量按独立模型核对首个实际间隔', async t => {
    const { DefaultScheduler } = await import('ts-fsrs');
    const { s, a, b, c, now, make, read, snapshot } = await setup(t, { enableShortTerm:false });
    const model = await DefaultScheduler({version});
    const weights = Array.from(model.model.config.weights);
    weights[2] *= 1.75;
    const deck = version === 'FSRS-6' ? a : b;
    await s.saveDeckConfig({folderId:deck,overrides:{fsrsVersion:version,fsrsWeights:weights}});
    const id = make(version === 'FSRS-6' ? a : c);
    const before = snapshot();
    const r = await s.simulateWorkload(deck);
    assert.equal(r.simulated,1);
    assert.equal(r.results.length,3);
    for (const scenario of r.results) {
      const reference = await DefaultScheduler({ version, weights, desiredRetention:scenario.retention,
        enableShortTerm:false, enableFuzz:false, learningSteps:[], relearningSteps:[], allowModelOverride:false });
      const initial = JSON.parse(read(id).state);
      assert.equal(initial.state,0);
      const next = reference.review({ card:{...initial,stabilityFast:0,dueAt:new Date(initial.dueAt),lastReviewAt:null},grade:3,now:new Date(now) });
      const expected = Math.max(1,Math.round(next.card.scheduledDays));
      const bucket = scenario.daily.findIndex((count,day)=>day>0 && count>0);
      assert.equal(bucket,expected<30?expected:-1);
    }
    assert.equal(snapshot(),before);
  });
}

for (const loadBalance of [false,true]) {
  test('F08 以真实良好预览对照实际落日，均衡开关 '+loadBalance, async t => {
    const { s, a, make, snapshot, now } = await setup(t, {
      desiredRetention:.9, enableShortTerm:false, reviewFuzz:true, loadBalance,
      easyDays:[1,1,.5,1,.5,1,.5], newCardWaitDays:0,
    });
    const id = make();
    const item = s.startDeck(a,'cards').item;
    assert.equal(item.id,id);
    const due = new Date(item.preview.find(x=>x.rating===3).dueAt);
    const start = new Date(now);
    start.setUTCDate(start.getUTCDate()-1);
    const day = d=>Date.UTC(d.getUTCFullYear(),d.getUTCMonth(),d.getUTCDate())/86400000;
    const expected = day(due)-day(start);
    assert.ok(expected>0 && expected<30);
    const before = snapshot();
    const r = await s.simulateWorkload(a);
    assert.equal(r.results.find(x=>x.retention===.9).daily.findIndex((n,i)=>i>0 && n>0),expected);
    assert.equal(snapshot(),before);
  });
}


test('F08 失配参数只影响该牌组，不能借另一模型估算', async t => {
  const { s, a, c, make, snapshot } = await setup(t);
  make(a);
  make(c);
  const before = snapshot();
  const profiles = s.pool.getProfiles();
  const resolve = profiles.resolve.bind(profiles);
  try {
    profiles.resolve = id => id === c ? { ...resolve(id), fsrsWeights: Array(20).fill(0.3) } : resolve(id);
    const r = await s.simulateWorkload(a);
    assert.equal(r.cards,2);
    assert.equal(r.simulated,1);
    assert.equal(r.skipped.modelError,1);
    assert.equal(r.models[0].skipped.modelError,1);
    assert.equal(r.models.length,1);
    assert.deepEqual(r.models[0].results,r.results);
  } finally {
    profiles.resolve = resolve;
  }
  assert.equal(snapshot(),before);
});

test('F08 49 与 50 条有效评分切换抽样来源，已撤销记录不参与', async t => {
  const { s, db, a, make, now } = await setup(t);
  const id = make(a);
  const insert = db.query("INSERT INTO review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details,undone_at) VALUES(?,?,?,3,'ts-fsrs/6.0.0:FSRS-6','{}','{}','{}',?)");
  for(let i=0;i<50;i++) insert.run('sample-'+i,id,now-500+i,i===49?now:null);
  const before = await s.simulateWorkload(a);
  assert.equal(before.historyCount,49);
  assert.deepEqual(before.models[0].sampling,{deck:0,model:1,good:0});
  insert.run('last',id,now-50,null);
  const after = await s.simulateWorkload(a);
  assert.equal(after.historyCount,50);
  assert.deepEqual(after.models[0].sampling,{deck:1,model:0,good:0});
});

test('F08 只读实际候选窗口，观察期外不展开关联，读取负载失败不能当作空载', async t => {
  const { s, db, a, now, make, snapshot } = await setup(t, {loadBalance:true,maximumInterval:30});
  const active = make(a);
  make(a,now+500*86400000);
  const outside = make(a,now+600*86400000);
  const query = db.query.bind(db);
  const windows = [], ids = [];
  let fail = false;
  t.mock.method(db,'query',sql=>{
    const stmt = query(sql);
    if (/JOIN card_relations/i.test(sql)) return {
      iterate(json) { ids.push(...JSON.parse(json)); return stmt.iterate(json); },
    };
    if (/GROUP BY r\.review_deck_id,\s*r\.due_at/i.test(sql)) return {
      iterate(json) {
        if(fail) throw Error('读取负载中断');
        windows.push(...JSON.parse(json));
        return stmt.iterate(json);
      },
    };
    return stmt;
  });
  const before = snapshot();
  const report = await s.simulateWorkload(a);
  assert.equal(report.simulated,3);
  assert.deepEqual(ids,[active]);
  assert.ok(windows.length>0);
  windows.sort((a,b)=>a.from-b.from);
  for (const [i,range] of windows.entries()) {
    assert.ok(range.from<range.to && range.to<now+65*86400000);
    if (i) assert.ok(windows[i-1].to<=range.from);
  }
  fail = true;
  await assert.rejects(s.simulateWorkload(a),/读取负载中断/);
  assert.equal(snapshot(),before);
  query('UPDATE review_cards SET due_at=? WHERE node_id=?').run(now+400*86400000,active);
  ids.length=0;
  const later = await s.simulateWorkload(a);
  assert.equal(later.simulated,3);
  assert.equal(later.results.length,3);
  assert.ok(later.results.every(row=>row.total===0));
  assert.deepEqual(ids,[]);
  assert.ok(outside);
});

test('F08 短间隔新卡不丢失整张卡，次日继续模拟', async t => {
  const { DefaultScheduler } = await import('ts-fsrs');
  const { s, b, c, make, read, snapshot } = await setup(t, {enableShortTerm:false,maximumInterval:1});
  const version = 'FSRS-6';
  const weights = Array.from((await DefaultScheduler({version})).model.config.weights);
  weights[2] = 0.1;
  await s.saveDeckConfig({folderId:b,overrides:{fsrsVersion:version,fsrsWeights:weights}});
  const id = make(c);
  const at = new Date(Date.UTC(2032,2,13,4));
  s.repository.query('UPDATE review_cards SET due_at=? WHERE node_id=?').run(+at,id);
  const native = await DefaultScheduler({version,weights,maximumInterval:1,desiredRetention:.95,enableShortTerm:false,
    enableFuzz:false,learningSteps:[],relearningSteps:[],allowModelOverride:false});
  const initial = JSON.parse(read(id).state);
  const next = native.review({card:{...initial,stabilityFast:0,dueAt:new Date(initial.dueAt),lastReviewAt:null},grade:3,now:at});
  assert.equal(next.card.state,2);
  assert.equal(next.card.scheduledDays,1);
  const before = snapshot();
  const report = await s.simulateWorkload(c);
  assert.equal(report.simulated,1);
  assert.equal(report.skipped.modelError,0);
  assert.equal(report.results.length,3);
  assert.deepEqual(report.results.find(x=>x.retention===.95).daily.slice(0,3),[0,1,1]);
  assert.equal(snapshot(),before);
});
