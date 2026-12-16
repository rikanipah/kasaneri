const {test}=require('node:test');
const assert=require('node:assert/strict');
const {tagLabel,tagFromLabel,splitTags}=require('../dist/storage-test.cjs');

test('内部标签在界面上显示成中文，leech 保持原样',()=>{
  assert.equal(tagLabel('hold'),'留存判断');
  assert.equal(tagLabel('buried'),'已搁置');
  assert.equal(tagLabel('leech'),'leech','leech 不改名');
  assert.equal(tagLabel('自定义标签'),'自定义标签','普通标签原样显示');
});

test('输入中文标签名会映射回内部值',()=>{
  assert.equal(tagFromLabel('留存判断'),'hold');
  assert.equal(tagFromLabel('留存判定'),'hold');
  assert.equal(tagFromLabel('已搁置'),'buried');
  assert.equal(tagFromLabel('leech'),'leech');
  assert.equal(tagFromLabel('  leech  '),'leech');
  assert.equal(tagFromLabel('自定义'),'自定义');
});

test('标签不能带空格：输入按空白拆成多个标签',()=>{
  assert.deepEqual(splitTags('a b'),['a','b']);
  assert.deepEqual(splitTags('a    b'),['a','b']);
  assert.deepEqual(splitTags('  a \t b  '),['a','b']);
  assert.deepEqual(splitTags('leech leech'),['leech']);
  assert.deepEqual(splitTags('留存判定 已搁置'),['hold','buried']);
  assert.deepEqual(splitTags('   '),[]);
  assert.equal(splitTags('x'.repeat(60))[0].length,40);
});

test('写入带空格的标签会被拒绝',async()=>{
  const {Repository,StudyService}=require('../dist/storage-test.cjs');
  const {mkdtempSync}=require('node:fs'),os=require('node:os');
  const {join}=require('node:path');
  const db=new Repository(join(mkdtempSync(join(os.tmpdir(),'tags-')),'library'));
  try{
    const service=await StudyService.create(db,()=>Date.now());
    const folder=db.create({kind:'folder',title:'资料'}).node;
    const card=db.create({kind:'cloze',parentId:folder.id,title:'卡'}).node;
    assert.throws(()=>service.setCardTag(card.id,'a b',true),/空格/u);
    service.setCardTag(card.id,'a',true);
    assert.deepEqual(db.query('SELECT tag FROM node_tags WHERE node_id=?').all(card.id).map(row=>row.tag),['a']);
  }finally{db.close();}
});
