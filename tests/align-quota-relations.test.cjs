const {test}=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {buildSync}=require('esbuild');
const mod={exports:{}};
const result=buildSync({stdin:{contents:`
 export {queryBatchRelated,queryRelatedDueOffsets} from './src/study/store/queries';
 export {queryDailyQuotaUsage} from './src/study/store/quota-sql';
 export {titleFrom} from './src/core/card';
`,resolveDir:process.cwd()},platform:'node',format:'cjs',bundle:true,write:false,loader:{'.md':'text'}});
new Function('module','require',result.outputFiles[0].text)(mod,require);
const {queryBatchRelated,queryRelatedDueOffsets,queryDailyQuotaUsage,titleFrom}=mod.exports;

test('自动标题取首行，按 Unicode 字符截断，不拼接下段',()=>{
  assert.equal(titleFrom('  标题   内容\r\n第二行'),'标题 内容');
  assert.equal(titleFrom('🙂'.repeat(41)+'\n正文'),'🙂'.repeat(40));
});
test('负载均衡单卡和批量双向识别直属父子、先修和关联，按卡去重并保留同日多张',t=>{
  const sql=new DatabaseSync(':memory:');
  t.after(()=>sql.close());
  sql.exec(`CREATE TABLE nodes(id TEXT PRIMARY KEY,parent_id TEXT,deleted_at INTEGER);
  CREATE TABLE card_relations(parent_id TEXT,child_id TEXT);
  CREATE TABLE card_dependency_overrides(prerequisite_id TEXT,dependent_id TEXT,mode TEXT);
  CREATE TABLE review_cards(node_id TEXT,enabled INTEGER,eligible INTEGER,stage INTEGER,due_at INTEGER);
  INSERT INTO nodes VALUES('root',NULL,NULL),('a','root',NULL),('b','a',NULL),('c','b',NULL),('d',NULL,NULL),('e',NULL,NULL),('f',NULL,NULL);
  INSERT INTO review_cards SELECT id,1,1,2,10 FROM nodes;
  INSERT INTO card_relations VALUES('a','b'),('a','f');
  INSERT INTO card_dependency_overrides VALUES('a','d','require'),('e','a','require'),('a','c','ignore');`);
  const repo={query:s=>sql.prepare(s)};
  const batch=queryBatchRelated(repo,['a','b','d','e','root','f']);
  assert.deepEqual(batch.get('a').map(x=>x.id).sort(),['b','d','e','f','root']);
  for(const [id,rows] of batch){
    assert.deepEqual(queryRelatedDueOffsets(repo,id,0,20),rows.map(r=>r.dueAt));
    if(id!=='a')assert.ok(rows.some(r=>r.id==='a'));
  }
  assert.deepEqual(queryRelatedDueOffsets(repo,'a',25,40,undefined,new Map([['d',30]])),[30]);
});
test('短期重复不占新卡或复习配额，普通跨日学习仍占用',t=>{
  const sql=new DatabaseSync(':memory:');
  t.after(()=>sql.close());
  sql.exec(`CREATE TABLE review_cards(node_id,review_deck_id);
  INSERT INTO review_cards VALUES('a','d');
  CREATE TABLE review_log(node_id,before_stage,before_state,details,reviewed_at,undone_at);`);
  for(const stage of [0,1,2,3]) for(const repeat of [true,false]) {
    sql.prepare("INSERT INTO review_log VALUES('a',?,'{\"dayLearning\":1}',?,10,NULL)").run(stage,JSON.stringify({shortTermRepeat:repeat}));
  }
  const [row]=queryDailyQuotaUsage({query:s=>sql.prepare(s)},0);
  assert.equal(row.newCount,1);assert.equal(row.reviewCount,3);
});
