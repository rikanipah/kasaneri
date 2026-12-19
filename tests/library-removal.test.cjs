const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {initializeNamedDefault,createLibraryEntry,setActiveLibrary,removeLibraryEntry,readLibraryRegistry,
 registerLibraryAtPath,prepareLibraryStartup,setLibrarySyncEnabled}=require('../dist/storage-test.cjs');

function fixture(t){
 const root=fs.mkdtempSync(join(tmpdir(),'kn-removal-'));
 t.after(()=>fs.rmSync(root,{force:true,recursive:true}));
 const state=join(root,'state'),data=join(root,'First');
 const first=initializeNamedDefault(state,data).entry;
 const second=createLibraryEntry(state,data,'Second',root).created;
 const managed=createLibraryEntry(state,data,'Managed').created;
 for(const entry of [first,second,managed]){
  const dir=join(entry.path,'library');
  fs.mkdirSync(join(dir,'assets'));
  for(const name of ['sync','trash']){
   fs.mkdirSync(join(entry.path,name));
   fs.writeFileSync(join(entry.path,name,'test'),'synthetic');
  }
  fs.writeFileSync(join(dir,'library.sqlite'),'synthetic');
  fs.writeFileSync(join(dir,'assets','file.txt'),entry.sharedId);
 }
 return {root,state,data,first,second,managed};
}

for(const key of ['first','second','managed'])for(const mode of ['detach','delete']){
 test('资料库 '+key+' '+mode+'，重启不复活登记，保留当前库',async t=>{
  const f=fixture(t),{state,data,first,second}=f;
  const target=f[key],active=target===first?second:first;
  setActiveLibrary(state,active.id);
  assert.throws(()=>removeLibraryEntry(state,data,active.id,mode),/正在使用/);
  setLibrarySyncEnabled(state,target.id,false);
  const file=join(target.path,'library','assets','file.txt');
  removeLibraryEntry(state,data,target.id,mode,target);
  assert.equal(readLibraryRegistry(state).libraries.some(x=>x.id===target.id),false);
  const boot=await prepareLibraryStartup(state,data,{dataDir:data});
  assert.equal(boot.entry.id,active.id);
  assert.equal(fs.existsSync(target.path),mode==='detach');
  for(const name of ['sync','trash'])assert.equal(fs.existsSync(join(target.path,name,'test')),mode==='detach');
  assert.equal(readLibraryRegistry(state).libraries.length,2);
  assert.ok(fs.existsSync(join(active.path,'library','library.sqlite')));
  if(mode==='detach'){
   assert.equal(fs.readFileSync(file,'utf8'),target.sharedId);
   const reopened=registerLibraryAtPath(state,data,target.path,undefined,true).entry;
   assert.equal(reopened.sharedId,target.sharedId);
   assert.equal(reopened.syncEnabled,false);
  }
  assert.ok(createLibraryEntry(state,data,'Later').created);
 });
}
test('彻底删除拒绝旧确认和身份替换，保留旁边的备份与个人文件',t=>{
 const {state,data,second:e}=fixture(t);
 const marker=join(e.path,'.kasaneri-identity.json'),original=fs.readFileSync(marker);
 assert.throws(()=>removeLibraryEntry(state,data,e.id,'delete',{...e,path:data}));
 fs.writeFileSync(marker,'{}');
 assert.throws(()=>removeLibraryEntry(state,data,e.id,'delete',e));
 fs.writeFileSync(marker,original);
 assert.ok(fs.existsSync(join(e.path,'library','library.sqlite')));
 fs.mkdirSync(join(e.path,'backups'));
 fs.writeFileSync(join(e.path,'personal.txt'),'keep');
 removeLibraryEntry(state,data,e.id,'delete',e);
 assert.equal(fs.existsSync(join(e.path,'library')),false);
 assert.ok(fs.existsSync(join(e.path,'backups')));
 assert.equal(fs.readFileSync(join(e.path,'personal.txt'),'utf8'),'keep');
});
test('登记写入失败时还原库目录和附件',t=>{
 const {state,data,second:e}=fixture(t);
 fs.mkdirSync(join(state,'libraries.json.'+process.pid+'.tmp'));
 assert.throws(()=>removeLibraryEntry(state,data,e.id,'delete',e));
 assert.equal(fs.readFileSync(join(e.path,'library','assets','file.txt'),'utf8'),e.sharedId);
 assert.ok(readLibraryRegistry(state).libraries.some(x=>x.id===e.id));
});
