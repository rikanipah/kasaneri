const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,mkdirSync}=require('node:fs'),os=require('node:os');
const {join,resolve}=require('node:path');
const {Repository,StudyService,DatabaseClient}=require('../dist/storage-test.cjs');
// 仅在测试里加载历史版本的建库工具，构造兼容性样本，桌面包不再携带教程。
const legacy={exports:{}};
const bundle=require('esbuild').buildSync({
  entryPoints:[resolve('src/data/seed-library.ts')],bundle:true,write:false,
  platform:'node',format:'cjs',loader:{'.md':'text'},
});
new Function('module','exports','require',bundle.outputFiles[0].text)(legacy,legacy.exports,require);
const {seedDefaultLibrary}=legacy.exports;
const parent=os.tmpdir();mkdirSync(parent,{recursive:true});
const repo=()=>new Repository(mkdtempSync(join(parent,'seed-')));
const CHINESE_TITLES=['渐进阅读','关于复习','关于待办','待办树','关于记忆树','markdown示例'];

test('历史样本生成器在默认文件夹里写入引导，重复打开不会重复塞',async()=>{
 const db=repo();
 try{
  const service=await StudyService.create(db);
  assert.equal(seedDefaultLibrary(db,id=>service.register(id)),true,'第一次应该塞进引导');
  const topics=db.query("SELECT title,content FROM nodes WHERE parent_id='folder:unfiled' AND deleted_at IS NULL ORDER BY position").all();
  assert.equal(topics.length,6,'默认文件夹里的引导主题');
  assert.deepEqual(topics.map(row=>row.title),CHINESE_TITLES);
  assert.ok(topics.every(row=>String(row.content).trim().length>40),'引导正文来自打包的 Markdown 文件');
  const reading=db.query("SELECT count(*) n FROM reading_state s JOIN nodes n ON n.id=s.node_id WHERE n.parent_id='folder:unfiled'").get();
  assert.equal(Number(reading.n),6,'引导卡片要进待办队列（有 reading_state）');
  assert.equal(seedDefaultLibrary(db,id=>service.register(id)),false,'第二次不再塞');
 }finally{db.close();}
});

test('已经有内容的资料库不会被塞引导',async()=>{
 const db=repo();
 try{
  const service=await StudyService.create(db),folder=db.ensureDefaultFolder();
  db.create({parentId:folder,kind:'topic',title:'我自己的卡',content:'x'});
  assert.equal(seedDefaultLibrary(db,id=>service.register(id)),false);
  assert.deepEqual(db.query("SELECT title FROM nodes WHERE parent_id='folder:unfiled' AND deleted_at IS NULL").all().map(row=>row.title),['我自己的卡']);
 }finally{db.close();}
});

test('历史样本生成器将旧版引导卡更新成当前文案，用户改过的不动',async()=>{
 const db=repo();
 const legacyTopics=require('../src/data/onboarding/legacy-v1.json');
 try{
  const service=await StudyService.create(db),folder=db.ensureDefaultFolder();
  // 模拟旧版写入的英文引导（正文与旧版完全一致）+ 一张用户改过的同标题卡片
  const legacy=db.create({parentId:folder,kind:'topic',title:legacyTopics[0].title,content:legacyTopics[0].content});
  const edited=db.create({parentId:folder,kind:'topic',title:'Directory Tree',content:'我自己改过的目录树说明'});
  db.setSetting('seedLibraryV1',true);
  assert.equal(seedDefaultLibrary(db,id=>service.register(id)),true,'旧库应该刷新一次');
  const refreshed=db.getNode(legacy.node.id);
  assert.notEqual(refreshed.content,legacyTopics[0].content,'旧版原文要被换成新文案');
  assert.equal(refreshed.title,'渐进阅读','标题也跟着界面语言更新');
  assert.equal(db.getNode(edited.node.id).content,'我自己改过的目录树说明','用户改过的卡片保持原样');
  assert.equal(seedDefaultLibrary(db,id=>service.register(id)),false,'刷新之后不再处理');
 }finally{db.close();}
});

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
  const {title,content}=require('../src/data/onboarding/legacy-v1.json')[0];
  for(const [name,body] of [[title,content],['Directory Tree','我的笔记'],['自建','保留']])
   db.create({kind:'topic',parentId,title:name,content:body});
  db.setSetting('seedLibraryV1',true);
  before=rows(db);
 }finally{db.close();}
 await openDesktop(dir,'zh-CN');
 await openDesktop(dir,'en');
 const check=new Repository(dir);
 try{assert.deepEqual(rows(check),before);}finally{check.close();}
});
