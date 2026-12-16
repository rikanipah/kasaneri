const test=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {Repository,CardRelations,migrateRelationsV48,mergeLibraryIntoRepository,collectSyncOps,applySyncOps}=require('../dist/storage-test.cjs');
function setup(t){
 const dir=mkdtempSync(join(tmpdir(),'relations-'));
 const db=new Repository(dir);
 t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true})});
 const folder=db.create({kind:'folder',title:'group'}).node;
 const cards=['one','two','three'].map(title=>db.create({kind:'topic',parentId:folder.id,title,content:'abc'}).node);
 const [a,b,c]=cards.map(v=>v.id).sort();
 const put=db.query('INSERT INTO card_relations(parent_id,child_id,kind,source_id,anchor,related_role) VALUES(?,?,?,?,?,?)');
 const add=(p,q,kind,source=null,anchor=null,role=null)=>put.run(p,q,kind,source,anchor,role);
 return {db,a,b,c,add,service:new CardRelations(db),nodes:[folder,...cards]};
}
const anchor=(quote,highlight='related')=>JSON.stringify({quote,prefix:'',suffix:'',start:0,highlight});
const rows=db=>db.query("SELECT * FROM card_relations ORDER BY parent_id,child_id,kind").all();
const trace=db=>db.query('SELECT * FROM relation_upgrade_v48 ORDER BY parent_id,child_id').all();
test('D06 same direction keeps valid existing anchor and archives both sides of conflict',t=>{
 const {db,a,b,c,add}=setup(t);
 add(a,b,'related',a,anchor('a'),'child');
 add(a,b,'memory',a,anchor('ab','memory'));
 add(c,b,'memory',c,anchor('abc','memory'));
 add(b,c,'related',b,'broken','parent');
 const events=()=>db.query('SELECT * FROM memory_events ORDER BY event_id').all();
 const before=events();
 assert.equal(migrateRelationsV48(db),true);
 assert.deepEqual(rows(db).map(r=>[r.related_role,r.source_id,r.anchor]),[['child',a,anchor('a')],['parent',c,anchor('abc')]]);
 const info=trace(db);
 assert.deepEqual(info.map(r=>[r.outcome,r.conflict]),[['merged',1],['merged',1]]);
 assert.equal(JSON.parse(info[0].original).anchor,anchor('ab','memory'));
 assert.equal(JSON.parse(info[0].previous).anchor,anchor('a'));
 assert.equal(JSON.parse(info[1].previous).anchor,'broken');
 assert.equal(migrateRelationsV48(db),false);
 assert.deepEqual(trace(db),info);assert.deepEqual(events(),before);
 assert.throws(()=>add(a,c,'memory'),/CHECK/);
 assert.deepEqual(db.query('PRAGMA foreign_key_check(card_relations)').all(),[]);
});
test('D06 opposite edges have distinct tree keys, anchors, removal and undo',t=>{
 const {db,a,b,add,service}=setup(t);
 add(a,b,'related',b,anchor('ab'),'parent');
 add(a,b,'memory',a,anchor('a'));
 migrateRelationsV48(db);
 const list=service.tree(a,'related').rows.filter(r=>r.id===b);
 assert.deepEqual(list.map(r=>r.relatedRole).sort(),['child','parent']);
 assert.equal(new Set(list.map(r=>r.key)).size,2);
 const before=rows(db);
 const removed=service.removeCurrent(a);
 assert.equal(rows(db).length,0);
 assert.ok(service.restore(removed.removed,removed.promoted));
 assert.deepEqual(rows(db),before);
 assert.equal(db.removeHighlight({id:b,sourceId:a}),true);
 assert.equal(db.anchors(b)[0].anchor.quote,'ab');
 assert.equal(db.anchors(a).length,0);
 assert.ok(service.remove(a,list.find(r=>r.relatedRole==='child').relation));
 assert.deepEqual(rows(db),[before[0]]);
 assert.equal(service.addMemoryChild(a,b),true);
 assert.equal(service.addMemoryChild(a,b),false);
 assert.equal(rows(db).length,2);
 assert.ok(rows(db).every(r=>r.kind==='related'));
});
test('D06 migration rolls back DDL and evidence and refuses conflicting table names',t=>{
 const {db,a,b,add}=setup(t);add(b,a,'memory');
 const before=rows(db);
 assert.throws(()=>db.transaction(()=>{migrateRelationsV48(db);throw Error('abort')}),/abort/);
 assert.deepEqual(rows(db),before);
 db.db.exec('CREATE TABLE relation_upgrade_v48(id TEXT);INSERT INTO relation_upgrade_v48 VALUES(42)');
 assert.throws(()=>migrateRelationsV48(db));
 assert.equal(db.query('SELECT id FROM relation_upgrade_v48').get().id,'42');
 assert.deepEqual(rows(db),before);
});
test('D06 upgraded import deduplicates remapped old and manual relations without losing anchors',t=>{
 const {db,a,b,c,add}=setup(t);
 add(a,b,'memory',a,anchor('a','memory'));
 add(a,b,'related',a,anchor('ab'),'child');
 add(b,c,'memory',b,anchor('abc','memory'));
 add(b,c,'related',c,anchor('a'),'parent');
 const target=setup(t).db;
 migrateRelationsV48(target);
 mergeLibraryIntoRepository(target,db.dataDir,'source');
 assert.equal(rows(target).length,3);
 assert.deepEqual(rows(target).map(r=>JSON.parse(r.anchor).quote).sort(),['a','ab','abc']);
 assert.ok(rows(target).every(r=>r.kind==='related'));
 assert.equal(trace(target).length,2);
});
test('D06 upgraded peers replay both directions and a single removal without collapsing keys',t=>{
 const {db,a,b,nodes,service}=setup(t);
 const peer=setup(t).db;
 peer.importData(nodes.map(n=>({id:n.id,parentId:n.parentId,sourceId:null,kind:n.kind,title:n.title,content:n.content??'',answer:'',anchor:null,position:0})),'peer');
 for(const repo of [db,peer])migrateRelationsV48(repo);
 const replay=()=>{
  const ids=db.query("SELECT event_id FROM memory_events WHERE scope='relation' ORDER BY updated_at DESC").all().map(r=>r.event_id);
  const ops=collectSyncOps(db,ids);applySyncOps(peer,ops);applySyncOps(peer,ops);
  assert.deepEqual(rows(peer),rows(db));
 };
 service.addRelated(b,a,'child');service.addRelated(a,b,'child');
 assert.equal(rows(db).length,2);replay();
 const edge=service.tree(a,'related').rows.find(r=>r.relatedRole==='child').relation;
 service.remove(a,edge);assert.equal(rows(db).length,1);replay();
});
test('D06 mixed old events in either order converge on independent directions',t=>{
 const {db,a,b,nodes,service}=setup(t);
 service.addMemoryChild(a,b);service.addRelated(b,a,'child');
 const ids=db.query("SELECT event_id FROM memory_events WHERE scope='relation'").all().map(r=>r.event_id);
 const ops=collectSyncOps(db,ids);
 assert.equal(ops.length,2);
 migrateRelationsV48(db);
 for(const order of [ops,[...ops].reverse()]){
  const peer=setup(t).db;
  peer.importData(nodes.map(n=>({id:n.id,parentId:n.parentId,sourceId:null,kind:n.kind,title:n.title,content:n.content??'',answer:'',anchor:null,position:0})),'peer');
  migrateRelationsV48(peer);
  for(const op of order)applySyncOps(peer,[op]);
  assert.deepEqual(rows(peer),rows(db));
  assert.equal(applySyncOps(peer,ops).applied,0);
  assert.deepEqual(rows(peer),rows(db));
 }
});
