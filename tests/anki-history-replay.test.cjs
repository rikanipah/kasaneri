const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { buildSync } = require('esbuild');
const { DefaultScheduler } = require('ts-fsrs');

const bundle = buildSync({
  entryPoints: ['src/study/analytics/card-replay.ts'],
  platform: 'node', bundle: true, format: 'cjs', write: false, loader: { '.md': 'text' },
});
const mod = {};
new Function('module', 'require', bundle.outputFiles[0].text)(mod, require);
const { replayCardHistory } = mod.exports;
const day = 86400000;
const start = new Date(2026, 0, 12, 12).getTime();

async function fixture(t, kind, edit = () => {}, version = 'FSRS-6') {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE review_log(event_id TEXT PRIMARY KEY,node_id TEXT,reviewed_at INTEGER,rating INTEGER,
    algorithm_version TEXT,before_state TEXT,after_state TEXT,details TEXT,undone_at INTEGER);
    CREATE INDEX review_log_card_time ON review_log(node_id,reviewed_at);
    CREATE TABLE nodes(id TEXT PRIMARY KEY,kind TEXT,deleted_at INTEGER);
    CREATE TABLE review_cards(node_id TEXT PRIMARY KEY,review_deck_id TEXT);
    CREATE TABLE review_decks(id TEXT PRIMARY KEY,deleted_at INTEGER);
    INSERT INTO nodes VALUES('n','cloze',NULL);
    INSERT INTO review_cards VALUES('n','d');
    INSERT INTO review_decks VALUES('d',NULL)`);
  const rows = [[-5*day,0,4],[-2*day,1,2],[-12000,kind,3],[0,0,1],[1000,0,3],[2*day,1,4]]
    .map(([offset,type,rating], index) => ({
      id: 'event'+index, at: start+offset, rating, algorithm:'anki:historical',
      details:{ sourceKey:'anki:1:source', anki:{cid:1700000000100,id:start+offset,ease:rating,type,factor:type?2500:0} },
    }));
  edit(rows);
  const insert = db.prepare("INSERT INTO review_log VALUES(?,'n',?,?,?,'null','null',?,?)");
  for (const r of rows.slice().reverse()) {
    insert.run(r.id,r.at,r.rating,r.algorithm,JSON.stringify(r.details),r.undone ?? null);
  }
  db.exec('PRAGMA query_only=ON');
  const scheduler = await DefaultScheduler({version,enableFuzz:false,allowModelOverride:false});
  const settings = {fsrsVersion:version,dayStartHour:4};
  const ctx = {
    store:{repository:{query:sql=>db.prepare(sql)}},
    pool:{schedulerForDeck:()=>scheduler, resolveDeck:()=>settings, getSettings:()=>settings},
    now:()=>start+4*day,
  };
  return (from=0,cutoff=0) => {
    settings.ignoreRevlogsBefore=cutoff;
    const items=rows.slice(from).map(({id,at,rating})=>({id,at,rating}));
    return replayCardHistory(ctx,'n',items,'d');
  };
}

test('同源导入卡重新初学时只重建新段的记忆，显示游标不切断前史', async t => {
  for (const kind of [1,2,3]) {
    const replay=await fixture(t,kind);
    const full=replay();
    assert.ok(full.every(p=>p.source==='replay'));
    assert.deepEqual(full.slice(3),replay(3,start));
    assert.deepEqual(full.slice(4),replay(4));
    assert.equal(full[2].until,start);
    assert.ok(Math.abs(full[3].stability-0.212)<1e-6);
    assert.ok(Math.abs(full[5].stability-4.71861839)<1e-5);
  }
});

test('连续初学保留第一次初学，不能把每个学习步当作重置', async t => {
  const replay=await fixture(t,0);
  assert.deepEqual(replay().slice(2),replay(2,start-12000));
  assert.notEqual(replay()[3].stability,replay(3,start)[0].stability);
});

test('混合、缺证、撤销、截尾与连续时间模型沿用原有回放', async t => {
  const normal=await fixture(t,1);
  const legacy=normal(0,start-5*day);
  for(const edit of [
    rows=>{rows[5].algorithm='ts-fsrs/6.0.0:FSRS-6'},
    rows=>{rows[5].details.sourceKey='anki:2:other'},
    rows=>{rows[3].details.anki.cid++},
    rows=>{delete rows[3].details.sourceKey},
    rows=>{rows[2].details.anki.id++},
    rows=>{rows[3].details.anki.ease=2},
    rows=>{rows[5].undone=start+3*day},
  ]) {
    const replay=await fixture(t,1,edit);
    assert.deepEqual(replay().slice(0,4),legacy.slice(0,4));
  }
  const continuous=await fixture(t,1,undefined,'FSRS-7');
  assert.deepEqual(continuous(),continuous(0,start-5*day));
});
