const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { optimizationFingerprint } = require('../dist/storage-test.cjs');

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE nodes(id TEXT PRIMARY KEY, kind TEXT, title TEXT, deleted_at INTEGER);
    CREATE TABLE review_decks(id TEXT PRIMARY KEY, title TEXT, parent_id TEXT, deleted_at INTEGER);
    CREATE TABLE review_cards(node_id TEXT PRIMARY KEY, review_deck_id TEXT, due_at INTEGER);
    CREATE TABLE review_log(event_id TEXT PRIMARY KEY,node_id TEXT,reviewed_at INTEGER,rating INTEGER,
      before_state TEXT,details TEXT,undone_at INTEGER);
    INSERT INTO review_decks VALUES ('A','A',NULL,NULL),('B','B',NULL,NULL),('C','C','A',NULL);
    INSERT INTO nodes VALUES ('a','cloze','a',NULL),('c','cloze','c',NULL),('b','cloze','b',NULL);
    INSERT INTO review_cards VALUES ('a','A',1),('b','B',2),('c','C',3);
  `);
  const at = Date.UTC(2026, 0, 12, 12);
  const insert = db.prepare("INSERT INTO review_log VALUES (?,?,?,?,'{}','{}',NULL)");
  for (let i = 0; i < 60; i++) insert.run('c'+i,'c',at+i,3);
  insert.run('a','a',at,4);
  insert.run('b','b',at,2);
  const repo = { query: sql => db.prepare(sql) };
  const digest = (folderId, extra = {}) => optimizationFingerprint(repo, {
    folderId, timezone: 'UTC', nextDayStartsAt: 4, modelVersion: 'FSRS-6',
    enableShortTerm: true, currentWeights: [], ...extra,
  });
  return { db, digest, insert, at };
}

test('训练指纹定位同刻等量变更、撤销、同步与移动，只影响有效训练范围', t => {
  const { db, digest, insert, at } = fixture(t);
  const snapshot = () => [null,'A','B','C'].map(id => digest(id));
  const initial = snapshot(), direct = digest('A',{includeDescendants:false});
  const changed = () => snapshot().map((hash,i) => hash !== initial[i]);
  db.exec("UPDATE review_log SET rating=1 WHERE event_id='c3'");
  assert.deepEqual(changed(),[true,true,false,true]);
  assert.equal(digest('A',{includeDescendants:false}),direct);
  db.exec("UPDATE review_log SET rating=3,undone_at=42 WHERE event_id='c3'");
  assert.deepEqual(changed(),[true,true,false,true]);
  db.exec("UPDATE review_log SET undone_at=NULL WHERE event_id='c3'");
  assert.deepEqual(snapshot(),initial);
  insert.run('sync','c',at+100,4);
  assert.deepEqual(changed(),[true,true,false,true]);
  db.exec("UPDATE review_log SET undone_at=100 WHERE event_id='sync'; UPDATE review_decks SET parent_id='B' WHERE id='C'");
  assert.deepEqual(changed(),[false,true,true,false]);
});

test('训练指纹排除标题、实际到期、截止前旧样本和无效评分，绑定转换后的状态与作答时长', t => {
  const { db, digest, insert, at } = fixture(t);
  const options = {ignoreRevlogsBefore:at};
  const first = digest('A',options);
  assert.match(first,/^[0-9a-f]{64}$/);
  db.exec("UPDATE review_decks SET title='new'; UPDATE nodes SET title='renamed'; UPDATE review_cards SET due_at=77");
  insert.run('old','c',at-1,3);
  insert.run('invalid','c',at+100,9);
  const writes = () => db.prepare('SELECT total_changes() AS n').get().n;
  const before = writes();
  assert.equal(digest('A',options),first);
  assert.equal(writes(),before);
  const recent = digest('A',{maxRows:8});
  db.exec("UPDATE review_log SET details='{\"durationMs\":123}' WHERE event_id='c3'");
  assert.notEqual(digest('A',options),first);
  assert.equal(digest('A',{maxRows:8}),recent);
  db.exec("UPDATE review_log SET details='{}',before_state='{\"state\":1}' WHERE event_id='c3'");
  assert.notEqual(digest('A',options),first);
  db.exec("UPDATE review_log SET details='{\"note\":1}',before_state='{\"state\":2}' WHERE event_id='c3'");
  assert.equal(digest('A',options),first);
});

test('训练指纹包含生效时区、日切、截止、模型、短期设置和比较权重', t => {
  const { digest, at } = fixture(t);
  const base = digest(null);
  for (const options of [
    { timezone:'Asia/Shanghai' }, { nextDayStartsAt:0 }, { ignoreRevlogsBefore:at-1 },
    { modelVersion:'FSRS-7' }, { enableShortTerm:false }, { currentWeights:[1,2] },
  ]) assert.notEqual(digest(null,options),base);
  const profile = { fsrsVersion:'FSRS-6', fsrsWeights:[1,2] };
  const compare = p => digest(null,{comparisonProfile:p});
  assert.equal(compare(profile),compare({...profile,theme:'dark'}));
  assert.notEqual(compare(profile),compare({...profile,fsrsWeights:[1,3]}));
  assert.equal(digest(null,{ignoreRevlogsBefore:'2026-01-12'}),digest(null,{ignoreRevlogsBefore:Date.UTC(2026,0,12,4)}));
});
