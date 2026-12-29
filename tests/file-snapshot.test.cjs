const test = require('node:test');
const assert = require('node:assert/strict');
const {mkdtempSync,rmSync,realpathSync}=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {Repository}=require('../dist/storage-test.cjs');
function fixture(t){
 const root=mkdtempSync(join(realpathSync(tmpdir()),'kn-file-history-'));
 const dir=join(root,'library');
 let db=new Repository(dir);
 t.after(()=>{db.close();assert.equal(realpathSync(root),root);rmSync(root,{recursive:true,force:true,maxRetries:4})});
 const create=title=>db.create({parentId:db.ensureDefaultFolder(),title,kind:'cloze',content:title,answer:'旧答案'}).node;
 const a=create('甲'),b=create('乙');
 const save=(content,answer='新答案')=>db.save({id:a.id,revision:db.getNode(a.id).revision,content,answer});
 return {a,b,db,save,reopen(){db.close();db=new Repository(dir);return db}};
}

test('单文件历史跨重开恢复正文和答案，不覆盖其他卡、学习记录和新的修订',t=>{
 const f=fixture(t),{a,b,save}=f;
 let db=f.db;
 assert.deepEqual(db.fileSnapshotList(),[]);
 save('甲','旧答案');
 assert.equal(db.fileSnapshotList().length,0);
 save('修改');
 const [old]=db.fileSnapshotList();
 assert.equal(old.preview,'甲');
 db=f.reopen();
 const other=db.getNode(b.id);
 const study=()=>db.query('SELECT * FROM review_cards WHERE node_id=?').all(a.id);
 const before=study();
 assert.throws(()=>db.fileSnapshotRestore({...old,nodeId:b.id}));
 assert.deepEqual(db.fileSnapshotRestore(old),{changed:true});
 assert.equal(db.getNode(a.id).content,'甲');
 assert.equal(db.getNode(a.id).answer,'旧答案');
 assert.deepEqual(db.getNode(b.id),other);
 assert.deepEqual(study(),before);
 assert.throws(()=>db.fileSnapshotRestore(old));
 const [back,same]=db.fileSnapshotList();
 assert.deepEqual(db.fileSnapshotRestore(same),{changed:false});
 assert.equal(db.fileSnapshotList().length,2);
 assert.deepEqual(db.fileSnapshotRestore(back),{changed:true});
 assert.equal(db.getNode(a.id).content,'修改');
});
test('写入回滚没有幽灵快照，删除隐藏，恢复后可见，整 24 小时失效且引用一起清理',t=>{
 const {db,a,save}=fixture(t);
 assert.throws(()=>db.transaction(()=>{save('回滚');throw Error('stop')}),/stop/);
 assert.deepEqual(db.fileSnapshotList(),[]);
 const id='a'.repeat(64);
 save('![[asset:'+id+']]');
 save('新值');
 const [item]=db.fileSnapshotList();
 const refs=()=>db.query('SELECT asset_id FROM local_snapshot_assets WHERE snapshot_id=?').all(item.id);
 assert.equal(refs()[0].asset_id,id);
 db.remove(a.id);assert.deepEqual(db.fileSnapshotList(),[]);
 db.trashRestore(a.id);assert.equal(db.fileSnapshotList().length,2);
 const now=Date.now();
 t.mock.method(Date,'now',()=>now);
 const setAge=age=>db.query('UPDATE local_file_snapshots SET created_at=? WHERE id=?').run(now-age,item.id);
 setAge(86400000-1);assert.ok(db.fileSnapshotList().some(x=>x.id===item.id));
 setAge(86400000);assert.throws(()=>db.fileSnapshotRestore({...item,revision:db.getNode(a.id).revision}));
 assert.ok(!db.fileSnapshotList().some(x=>x.id===item.id));assert.deepEqual(refs(),[]);
});

for(const concurrent of [false,true])test('单文件恢复只同步恢复结果，重复接收和对端并发保护 '+concurrent,t=>{
 const {ContentJournal}=require('../dist/storage-test.cjs');
 const root=mkdtempSync(join(tmpdir(),'kn-history-sync-'));
 const first=new Repository(join(root,'a')),second=new Repository(join(root,'b'));
 t.after(()=>{first.close();second.close()});
 const deck={id:'10',parentId:null,sourceId:null,kind:'folder',title:'目录',content:'',answer:'',anchor:null,position:1,priority:null};
 const card={...deck,id:'11',parentId:'10',kind:'cloze',title:'题',content:'旧正文',answer:'旧答案'};
 for(const db of [first,second])db.importData([deck,card],'snapshot-fixture');
 const a=new ContentJournal(first),b=new ContentJournal(second);
 a.captureDirty();b.captureDirty();
 const edit=(db,text)=>db.save({id:'11',revision:db.getNode('11').revision,content:text,answer:'改后'});
 edit(first,'新正文');b.receive(a.captureDirty());assert.equal(b.apply('11').status,'applied');
 const original=first.fileSnapshotList()[0];
 assert.ok(second.fileSnapshotList().every(x=>x.id!==original.id));
 if(concurrent){edit(second,'对端改文');b.captureDirty()}
 assert.ok(first.fileSnapshotRestore(original).changed);
 const changes=a.captureDirty();
 assert.equal(changes.length,1);
 assert.equal(changes[0].value.content,'旧正文');
 assert.ok(!JSON.stringify(changes).includes(original.id));
 b.receive(changes);
 const result=b.apply('11');
 if(concurrent){assert.notEqual(result.status,'applied');assert.ok(b.listConflicts().length)}
 else assert.equal(result.status,'applied');
 const expected=second.getNode('11');
 assert.equal(expected.content,concurrent?'对端改文':'旧正文');
 assert.equal(expected.answer,concurrent?'改后':'旧答案');
 const count=second.fileSnapshotList().length;
 b.receive(changes);b.apply('11');
 assert.equal(second.fileSnapshotList().length,count);
 assert.equal(second.getNode('11').revision,expected.revision);
});

test('单卡预览只读完整正文与答案，过期或并发修改拒绝，恢复保留评分排程和关系',async t=>{
 const {StudyService,CardRelations}=require('../dist/storage-test.cjs');
 const f=fixture(t),{a,b,db,save}=f;
 const oldBody='很长的正文'.repeat(70)+'原文';
 save(oldBody,'原答案');
 save('新正文','新答案');
 const study=await StudyService.create(db,()=>Date.now()+10000);
 study.register(a.id);study.setEnabled(a.id,true);
 const snap=study.start(null,'cards');
 study.grade({sessionId:snap.sessionId,token:snap.item.token,revision:snap.item.revision,rating:3});
 new CardRelations(db).addRelated(a.id,b.id);
 const item=db.fileSnapshotList().find(x=>x.nodeId===a.id&&x.preview===oldBody.slice(0,100));
 const preserved=()=>[db.getNode(b.id),...['review_cards','review_log','reading_state','card_relations'].map(table=>db.query('SELECT * FROM '+table).all())];
 const original=preserved();
 assert.ok(original[2].some(x=>x.node_id===a.id&&x.rating===3));
 const writes=()=>db.query('SELECT total_changes() AS n').get().n;
 const n=writes();
 assert.deepEqual(db.fileSnapshotCompare(item),{current:{content:'新正文',answer:'新答案'},selected:{content:oldBody,answer:'原答案'},same:false});
 assert.equal(writes(),n);
 assert.throws(()=>db.fileSnapshotCompare({...item,nodeId:b.id}));
 save('并发新稿');
 assert.throws(()=>db.fileSnapshotCompare(item));
 assert.throws(()=>db.fileSnapshotRestore(item));
 assert.equal(db.getNode(a.id).content,'并发新稿');
 const fresh=db.fileSnapshotList().find(x=>x.id===item.id);
 assert.equal(db.fileSnapshotRestore(fresh).changed,true);
 assert.equal(db.getNode(a.id).content,oldBody);
 assert.equal(db.getNode(a.id).answer,'原答案');
 assert.deepEqual(preserved(),original);
 const restored=db.fileSnapshotList().find(x=>x.id===item.id);
 assert.equal(db.fileSnapshotCompare(restored).same,true);
 t.mock.method(Date,'now',()=>restored.createdAt+86400000);
 assert.throws(()=>db.fileSnapshotCompare(restored));
 assert.throws(()=>db.fileSnapshotRestore(restored));
});

test('超过 300 份仍能跨重开找到并恢复最早的快照',t=>{
 const f=fixture(t);
 for(let i=0;i<325;i++)f.save('版本'+i);
 const db=f.reopen(), rows=db.fileSnapshotList();
 assert.equal(rows.length,325);
 assert.deepEqual(db.fileSnapshotList(301),rows.slice(0,301));
 assert.equal(rows.at(-1).preview,'甲');
 assert.equal(db.fileSnapshotRestore(rows.at(-1)).changed,true);
 assert.equal(db.getNode(f.a.id).content,'甲');
});

test('本库 48 小时快照跨写入和重开，缩短到 1 小时后列表与恢复同步过期',t=>{
 const f=fixture(t), {db,save}=f;
 db.setSetting('snapshotHours',48);
 save('第一版');
 const [item]=db.fileSnapshotList();
 db.query('UPDATE local_file_snapshots SET created_at=? WHERE id=?').run(Date.now()-36*3600000,item.id);
 save('第二版');
 const next=f.reopen(), old=next.fileSnapshotList().find(x=>x.id===item.id);
 assert.ok(old);
 assert.equal(next.fileSnapshotRestore(old).changed,true);
 assert.equal(next.getNode(f.a.id).content,'甲');
 next.setSetting('snapshotHours',1);
 assert.throws(()=>next.fileSnapshotRestore({...old,revision:next.getNode(f.a.id).revision}));
 assert.ok(!next.fileSnapshotList().some(x=>x.id===item.id));
});
