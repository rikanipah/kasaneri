const test = require('node:test');
const assert = require('node:assert/strict');
const {mkdtempSync}=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {Repository}=require('../dist/storage-test.cjs');
function fixture(t){
 const dir=join(mkdtempSync(join(tmpdir(),'kn-file-history-')),'library');
 let db=new Repository(dir);
 t.after(()=>db.close());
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
