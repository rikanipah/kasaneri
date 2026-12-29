const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,mkdirSync}=require('node:fs'),os=require('node:os');
const {join,resolve}=require('node:path');
const {Repository,DatabaseClient}=require('../dist/storage-test.cjs');
const parent=os.tmpdir();mkdirSync(parent,{recursive:true});

async function openDesktop(dir,locale){
 const {Worker}=require('node:worker_threads');
 const client=new DatabaseClient(new Worker(resolve('dist/worker.cjs'),{
  workerData:{libraryDir:dir,trashDir:join(dir,'..','trash'),locale,contentSync:true},
 }),()=>{});
 try{await client.ready;}finally{await client.close();}
}

for(const locale of ['zh-CN','en']) test('桌面新库和重开只保留默认目录，无教程和待办 · '+locale,async t=>{
 const root=mkdtempSync(join(parent,'kn-empty-')),dir=join(root,'library');
 t.after(()=>require('node:fs').rmSync(root,{recursive:true,force:true,maxRetries:3}));
 for(let i=0;i<2;i++){
  await openDesktop(dir,locale);
  const db=new Repository(dir);
  try{
   assert.equal(db.query("SELECT count(*) n FROM nodes WHERE id='folder:unfiled' AND deleted_at IS NULL").get().n,1);
   assert.equal(db.query("SELECT count(*) n FROM nodes WHERE kind!='folder'").get().n,0);
   assert.equal(db.query("SELECT count(*) n FROM reading_state").get().n,0);
   assert.ok(!db.getSetting('seedLibraryV2'));
  }finally{db.close();}
 }
});

test('桌面旧库重开不改写原版教程、用户修改及自建卡',async t=>{
 const root=mkdtempSync(join(parent,'kn-preserve-')),dir=join(root,'library');
 t.after(()=>require('node:fs').rmSync(root,{recursive:true,force:true,maxRetries:3}));
 const db=new Repository(dir);
 const rows=repo=>repo.query("SELECT id,title,content,revision,deleted_at FROM nodes WHERE kind='topic' ORDER BY id").all();
 let before;
 try{
  const parentId=db.ensureDefaultFolder();
  for(const [name,body] of [
   ['Welcome to Incremental Reading','Legacy welcome tutorial body'],
   ['Directory Tree','我的笔记'],
   ['自建','保留'],
  ])
   db.create({kind:'topic',parentId,title:name,content:body});
  db.setSetting('seedLibraryV1',true);
  before=rows(db);
 }finally{db.close();}
 await openDesktop(dir,'zh-CN');
 await openDesktop(dir,'en');
 const check=new Repository(dir);
 try{assert.deepEqual(rows(check),before);}finally{check.close();}
});
