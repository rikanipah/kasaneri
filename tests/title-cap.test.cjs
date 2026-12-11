const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync}=require('node:fs'),os=require('node:os');
const {join}=require('node:path');
const {Repository}=require('../dist/storage-test.cjs');
const parent=os.tmpdir();
const chars=text=>Array.from(text).length;
test('schema 26：标题一律硬截 40 字，文件夹名与垃圾桶里的不动',()=>{
 let db=new Repository(mkdtempSync(join(parent,'title-cap-')));
 let reopened;
 try{
  const folderTitle='文件夹'.repeat(20);
  const folder=db.create({kind:'folder',title:folderTitle}).node;
  const material=db.create({kind:'material',title:'提取'.repeat(40),parentId:folder.id}).node;
  db.save({id:material.id,revision:material.revision,content:'正文',answer:''});
  const cloze=db.create({kind:'cloze',title:'长'.repeat(60),parentId:material.id,content:'问',answer:'答'}).node;
  const short=db.create({kind:'topic',title:'短标题',parentId:folder.id}).node;
  const trashed=db.create({kind:'material',title:'垃圾'.repeat(40),parentId:folder.id}).node;
  db.remove(trashed.id);
  // 退回 25 版，重开时依次跑 26/27 版迁移
  db.db.exec('PRAGMA user_version=25');
  const path=db.dataDir;
  db.close();db=null;
  reopened=new Repository(path);
  const title=id=>String(reopened.query('SELECT title FROM nodes WHERE id=?').get(id).title);
  assert.equal(chars(title(material.id)),40);
  assert.ok(title(material.id).startsWith('提取提取'),'截断保留开头');
  assert.equal(chars(title(cloze.id)),40);
  assert.equal(title(folder.id),folderTitle,'文件夹名不动');
  assert.equal(title(short.id),'短标题','短标题不动');
  assert.equal(chars(title(trashed.id)),80,'垃圾桶里的不动');
  assert.equal(reopened.info().schemaVersion,46);
 }finally{db?.close();reopened?.close();}
});

test('schema 27：带「检测 · 」的自动标题改成按正文命名，手动标题不动',()=>{
 let db=new Repository(mkdtempSync(join(parent,'cloze-title-')));
 let reopened;
 try{
  const folder=db.create({kind:'folder',title:'牌组'}).node;
  const auto=db.create({kind:'cloze',parentId:folder.id,title:'检测 · 旧答案',content:'物质的量浓度简称浓度，符号为 c',answer:'旧答案'}).node;
  const manual=db.create({kind:'cloze',parentId:folder.id,title:'我自己起的名字',content:'随便什么正文',answer:'答案'}).node;
  db.db.exec('PRAGMA user_version=26');
  const path=db.dataDir;
  db.close();db=null;
  reopened=new Repository(path);
  const title=id=>String(reopened.query('SELECT title FROM nodes WHERE id=?').get(id).title);
  assert.equal(title(auto.id),'物质的量浓度简称浓度，符号为 c');
  assert.equal(title(manual.id),'我自己起的名字');
 }finally{db?.close();reopened?.close();}
});

test('新建检测卡不再加「检测 · 」前缀，和主题/提取一样按正文命名',()=>{
 const db=new Repository(mkdtempSync(join(parent,'cloze-create-')));
 try{
  const folder=db.create({kind:'folder',title:'牌组'}).node;
  const cloze=db.create({kind:'cloze',parentId:folder.id,content:'这是检测内容',answer:'这是答案'}).node;
  assert.equal(db.getNode(cloze.id).title,'这是检测内容');
  const empty=db.create({kind:'cloze',parentId:folder.id}).node;
  assert.equal(db.getNode(empty.id).title,'未命名检测卡');
 }finally{db.close();}
});

test('标题行内 LaTeX 解析：纯文本零开销返回 null，支持 $...$ 与 \\(...\\) 并忽略转义与孤立美元符',()=>{
 const {parseInlineTitleMath}=require('../dist/storage-test.cjs');
 assert.equal(parseInlineTitleMath('普通纯文本标题'),null);
 assert.equal(parseInlineTitleMath('价格 $100 元'),null);
 assert.equal(parseInlineTitleMath('转义 \\$x\\$ 不触发'),null);
 assert.deepEqual(parseInlineTitleMath('能量 $E=mc^2$ 与 \\(\\alpha+\\beta\\) 定理'),[
  {type:'text',value:'能量 '},
  {type:'math',formula:'E=mc^2'},
  {type:'text',value:' 与 '},
  {type:'math',formula:'\\alpha+\\beta'},
  {type:'text',value:' 定理'},
 ]);
});
