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

for(const opposite of [false,true])test('D06 converted memory survives legacy manual removal and respects later deletion '+opposite,t=>{
 const {db,a,b,nodes,service}=setup(t);
 const makePeer=()=>{
  const peer=setup(t).db;
  peer.importData(nodes.map(n=>({id:n.id,parentId:n.parentId,sourceId:null,kind:n.kind,title:n.title,content:n.content??'',answer:'',anchor:null,position:0})),'peer');
  migrateRelationsV48(peer);
  return peer;
 };
 const ops=()=>collectSyncOps(db,db.query("SELECT event_id FROM memory_events WHERE scope='relation' ORDER BY updated_at,event_id").all().map(r=>r.event_id));
 assert.ok(service.addMemoryChild(a,b));
 assert.ok(opposite?service.addRelated(b,a,'child'):service.addRelated(a,b,'child'));
 assert.ok(service.remove(a,{parentId:a,childId:b,kind:'related'}));
 const old=ops();
 assert.equal(old.length,3);
 migrateRelationsV48(db);
 const all=ops(),fix=all.at(-1);
 assert.equal(all.length,4);
 assert.deepEqual(all.slice(0,3),old);
 assert.equal(fix.reviewedAt,old.at(-1).reviewedAt);
 assert.match(fix.id,/^memory:v48:/);
 const expected=rows(db);
 assert.equal(expected.length,1);
 const existing=makePeer();
 for(const op of old)applySyncOps(existing,[op]);
 if(!opposite)assert.equal(rows(existing).length,0);
 applySyncOps(existing,[fix]);
 assert.deepEqual(rows(existing),expected);
 assert.equal(applySyncOps(existing,all).applied,0);
 const other=makePeer();
 for(const op of all.toReversed())applySyncOps(other,[op]);
 assert.deepEqual(rows(other),expected);
 assert.ok(service.remove(a,{parentId:a,childId:b,kind:'related'}));
 const off=ops().at(-1);
 assert.ok(off.reviewedAt>fix.reviewedAt);
 for(const batch of [[...old,off,fix],[off,...all],all.concat(off)]){
  const replica=makePeer();
  for (const op of batch) applySyncOps(replica,[op]);
  assert.deepEqual(rows(replica),[]);
  assert.equal(applySyncOps(replica,all).applied,0);
  assert.deepEqual(rows(replica),[]);
 }
});
test('D06 merging a live manual edge and removing it after migration emits no correction',t=>{
 const {db,a,b,service}=setup(t);
 service.addMemoryChild(a,b);
 service.addRelated(a,b,'child');
 migrateRelationsV48(db);
 assert.ok(service.remove(a,{parentId:a,childId:b,kind:'related'}));
 assert.equal(migrateRelationsV48(db),false);
 assert.equal(db.query("SELECT count(*) n FROM memory_events WHERE event_id LIKE 'memory:v48:%'").get().n,0);
 assert.deepEqual(rows(db),[]);
});
test('D06 existing v48 source that already deleted the converted edge only relays a removal',async t=>{
 const {db,a,b,nodes,service}=setup(t);
 service.addMemoryChild(a,b);
 service.addRelated(b,a,'child');
 service.remove(a,{parentId:a,childId:b,kind:'related'});
 const peer=setup(t).db;
 peer.importData(nodes.map(n=>({id:n.id,parentId:n.parentId,sourceId:null,kind:n.kind,title:n.title,content:n.content??'',answer:'',anchor:null,position:0})),'peer');
 migrateRelationsV48(peer);
 const ids=()=>db.query("SELECT event_id FROM memory_events WHERE scope='relation' ORDER BY updated_at,event_id").all().map(e=>e.event_id);
 for(const op of collectSyncOps(db,ids()))applySyncOps(peer,[op]);
 assert.equal(rows(peer).length,1);
 const {openLibraryV48}=require('../dist/storage-test.cjs');
 const dir=db.dataDir,backup=dir+'-backup';
 t.after(()=>rmSync(backup,{recursive:true,force:true}));
 db.setSetting('convertedRelationEventsV48',true);
 const {repository:prior}=await openLibraryV48(dir,backup);
 try{
  assert.ok(new CardRelations(prior).remove(a,{parentId:a,childId:b,kind:'related'}));
  prior.query("DELETE FROM settings WHERE key='convertedRelationEventsV48'").run();
 } finally {prior.close()}
 const {repository:updated}=await openLibraryV48(dir,backup);
 try{
  const proof=collectSyncOps(updated,ids().filter(id=>id.startsWith('memory:v48:')));
  assert.equal(proof.length,1);
  assert.equal(JSON.parse(proof[0].afterState).state,'off');
  applySyncOps(peer,proof);
  assert.deepEqual(rows(peer),[]);
  assert.deepEqual(rows(updated),[]);
 }finally{updated.close()}
});
test('D06 reverse temporary removal reaches the converted source and survives replay and reopen',async t=>{
 const {db,a,b,nodes,service}=setup(t);
 const peer=setup(t).db;
 peer.importData(nodes.map(n=>({id:n.id,parentId:n.parentId,sourceId:null,kind:n.kind,title:n.title,content:n.content??'',answer:'',anchor:null,position:0})),'peer');
 migrateRelationsV48(peer);
 const ops=d=>collectSyncOps(d,d.query("SELECT event_id FROM memory_events WHERE scope='relation' ORDER BY updated_at,event_id").all().map(e=>e.event_id));
 assert.ok(service.addMemoryChild(a,b));
 assert.ok(service.addRelated(b,a,'child'));
 assert.ok(service.remove(a,{parentId:a,childId:b,kind:'related'}));
 for(const op of ops(db))applySyncOps(peer,[op]);
 const upgraded=await require('../dist/storage-test.cjs').openLibraryV48(db.dataDir,db.dataDir+'-upgrade');
 upgraded.repository.close();
 t.after(()=>rmSync(db.dataDir+'-upgrade',{recursive:true,force:true}));
 const receiver=new CardRelations(peer);
 const edge=receiver.tree(a,'related').rows.find(r=>r.id===b);
 assert.equal(edge.relation.parentId,b);
 assert.ok(receiver.remove(a,edge.relation));
 const off=ops(peer).at(-1);
 assert.equal(JSON.parse(off.afterState).payload.reverseSlot,true);
 const before=rows(db)[0];
 applySyncOps(peer,ops(db));
 assert.deepEqual(rows(peer),[]);
 applySyncOps(db,[off]);
 assert.deepEqual(rows(db),[]);
 for(const target of [db,peer]) {
  assert.equal(applySyncOps(target,ops(db)).applied,0);
  assert.deepEqual(rows(target),[]);
 }
 // 模拟旧版已收齐事件但仍残留主方向关系的库。
 db.query("INSERT INTO card_relations(parent_id,child_id,kind,related_role) VALUES(?,?,'related',?)").run(a,b,before.related_role);
 db.query("DELETE FROM settings WHERE key='temporaryRelationRemovalsV48'").run();
 const backup=db.dataDir+'-repair';
 t.after(()=>rmSync(backup,{recursive:true,force:true}));
 const {repository:reopened}=await require('../dist/storage-test.cjs').openLibraryV48(db.dataDir,backup);
 try{
  assert.deepEqual(rows(reopened),[]);
  assert.equal(ops(reopened).length,5);
  assert.ok(new CardRelations(reopened).addRelated(a,b,'child'));
  applySyncOps(reopened,[off]);
  assert.equal(rows(reopened).length,1);
 }finally{reopened.close()}
});
