const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {createHash}=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const {openLibraryV48,archiveRoot,createArchive,watchArchives,versions,prune,due,retained,
 unpackArchive,compareArchive,writeBackupPackage,importLibraryAsNew,restoreSnapshot,Repository}=require('../dist/storage-test.cjs');

const day=86400000;
test('回溯替换失败时冲突和附件回收站原样退回，成功后同时切换',async t=>{
 const {replaceArchiveExtras}=require('../dist/storage-test.cjs');
 const root=fs.mkdtempSync(join(tmpdir(),'kn-version-extras-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:4}));
 const folder=join(root,'snapshot');
 const live={trash:join(root,'live','trash'),conflicts:join(root,'live','sync','conflicts')};
 const init=(base,text)=>{
 const assets=join(base,'trash','assets'),conflicts=join(base,'sync','conflicts');
 fs.mkdirSync(assets,{recursive:true});fs.mkdirSync(conflicts,{recursive:true});
 fs.writeFileSync(join(assets,'file'),text);
 fs.writeFileSync(join(assets,'manifest.json'),JSON.stringify([{trashName:'file',size:text.length,id:createHash('sha256').update(text).digest('hex')}]));
 fs.writeFileSync(join(conflicts,'content-history.jsonl'),text);
 };
 init(folder,'old');init(join(root,'live'),'new');
 const read=()=>[join(live.trash,'assets','file'),join(live.conflicts,'content-history.jsonl')].map(f=>fs.readFileSync(f,'utf8'));
 await assert.rejects(replaceArchiveExtras(folder,live,async()=>{throw Error('failed commit');}),/failed commit/);
 assert.deepEqual(read(),['new','new']);
 await replaceArchiveExtras(folder,live,async()=>{});
 assert.deepEqual(read(),['old','old']);
});
async function fixture(t){
 const root=fs.mkdtempSync(join(tmpdir(),'kn-archive-suite-'));
 const library=join(root,'source','library');
 const {repository:db}=await openLibraryV48(library,join(root,'upgrades'));
 t.after(()=>{
 if(db.db.isOpen)db.close();
 fs.rmSync(root,{recursive:true,force:true,maxRetries:4});
 });
 const id=db.create({parentId:db.ensureDefaultFolder(),kind:'cloze',title:'测试',content:'初稿',answer:'答案'}).node.id;
 function edit(content){
 db.save({id,content,answer:'答案',revision:db.getNode(id).revision});
 }
 return {root,library,db,id,edit};
}
test('日常自动存档按静止、持续操作、正常关闭判断，未改动不重复',async t=>{
 const {library,edit}=await fixture(t);
 assert.equal(due(300000,1,1),false);
 assert.equal(due(300001,1,1),true);
 assert.equal(due(1800001,1,1800000),true);
 const errors=[];
 const flush=()=>watchArchives(library,(_,error)=>errors.push(error))();
 await flush();
 await flush();
 assert.equal((await versions(archiveRoot(library))).length,1);
 edit('新版');
 await flush();
 assert.deepEqual(errors,[]);
 assert.equal((await versions(archiveRoot(library))).length,2);
 const now=Date.now();
 const rows=[['manual',12],['daily',0.1],['daily',0.2],['daily',2],['daily',2],['restore',2],['force',2],['upgrade',7]].map(([reason,d])=>({at:now-d*day,reason,paused:0}));
 assert.equal(retained(rows,now).length,6);
});
test('历史附件分块复用、独立导入和跨月剩余期限，回溯后仍可恢复其余版本',async t=>{
 const {root,library,db,id,edit}=await fixture(t);
 const bytes=Buffer.alloc(2*1024*1024,42);
 const hash=createHash('sha256').update(bytes).digest('hex');
 fs.mkdirSync(join(library,'assets'),{recursive:true});
 fs.writeFileSync(join(library,'assets',hash),bytes);
 db.registerAsset({id:hash,relativePath:hash,mime:'application/octet-stream',size:bytes.length,filename:'历史.bin'});
 edit('![[asset:'+hash+']]');
 const now=Date.now();
 const first=await createArchive(library,'manual',undefined,undefined,now-6*day);
 const auto=await createArchive(library,'restore',undefined,undefined,now-5*day);
 const chunks=v=>v.files.find(file=>file.path.endsWith(hash)).chunks;
 assert.deepEqual(chunks(first),chunks(auto));
 assert.equal(new Set(chunks(first)).size,1);
 edit('后稿');
 const third=await createArchive(library,'manual');
 const diff=await unpackArchive(library,first.id,folder=>compareArchive(library,join(folder,'library'),0));
 assert.ok(diff.rows.some(row=>row.group==='nodes'&&row.now.includes('后稿')&&row.then.includes(hash)));
 const file=await writeBackupPackage(library,'整库',root,()=>{});
 db.close();
 fs.renameSync(join(root,'source'),join(root,'gone'));
 const later=now+30*day;
 t.mock.method(Date,'now',()=>later);
 const {created}=await importLibraryAsNew(join(root,'state'),join(root,'data'),file);
 const live=join(created.path,'library');
 const dir=archiveRoot(live);
 const rows=await versions(dir);
 assert.equal(rows.length,3);
 assert.equal(rows.find(v=>v.id===auto.id).at,auto.at);
 assert.equal((await prune(dir,later+day)).length,3);
 for(const v of [first,third,auto]){
 await unpackArchive(live,v.id,async (folder,extras,version)=>{
 assert.equal(extras,false);
 assert.deepEqual(fs.readFileSync(join(folder,'library','assets',hash)),bytes);
 await restoreSnapshot(folder,live,async()=>{},undefined,undefined,version);
 });
 const repo=new Repository(live);
 try{assert.equal(repo.getNode(id).content,v===third?'后稿':'![[asset:'+hash+']]');}
 finally{repo.close();}
 }
 const branch=await createArchive(live,'manual');
 assert.equal(branch.parent,auto.id);
 assert.equal((await prune(dir,later+day,branch.id)).length,3);
 assert.equal((await prune(dir,later+2*day)).length,2);
 assert.equal((await prune(dir,later+3*day,first.id)).length,1);
 await unpackArchive(live,third.id,async folder=>{
 const raw=new DatabaseSync(join(folder,'library','library.sqlite'),{readOnly:true});
 try{assert.equal(raw.prepare('SELECT content FROM nodes WHERE id=?').get(id).content,'后稿');}finally{raw.close();}
 });
});
