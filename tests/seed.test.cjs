const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,mkdirSync}=require('node:fs'),os=require('node:os');
const {join,resolve}=require('node:path');
const {Repository,StudyService,seedDefaultLibrary}=require('../dist/storage-test.cjs');
const parent=os.tmpdir();mkdirSync(parent,{recursive:true});
const repo=()=>new Repository(mkdtempSync(join(parent,'seed-')));
const CHINESE_TITLES=['渐进阅读','关于复习','关于待办','待办树','关于关联树','markdown示例'];

test('新资料库在默认文件夹里自带引导，重复打开不会重复塞',async()=>{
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

test('上一版留下的引导卡会被更新成当前文案，用户改过的不动',async()=>{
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
