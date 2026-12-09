// 同步回放写正文之后，本端子卡的锚点要跟着重算，否则对端一改正文高亮就没了。
const test=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync}=require('node:fs'),os=require('node:os');
const {join}=require('node:path');
const {Repository}=require('../dist/storage-test.cjs');

function repo(){return new Repository(mkdtempSync(join(os.tmpdir(),'sync-anchor-')));}

test('同步写回正文后重算子卡锚点：插入文字时区间右移',()=>{
  const db=repo();
  try{
    const folder=db.create({kind:'folder',title:'资料'}).node;
    const parent=db.create({kind:'topic',parentId:folder.id,content:'第一段 第二段'}).node;
    const child=db.create({kind:'material',parentId:parent.id,from:0,to:3,revision:parent.revision}).node;
    assert.equal(db.getNode(child.id).anchor.quote,'第一段');

    const current=db.getNode(parent.id);
    db.writeSyncedNode({...current,content:'新增 第一段 第二段',answer:''},current);

    const anchor=db.getNode(child.id).anchor;
    assert.ok(anchor,'锚点还在');
    assert.deepEqual(anchor.ranges,[{start:3,end:6}],'区间跟着文字右移');
    assert.equal(anchor.quote,'第一段');
  }finally{db.close();}
});

test('同步写回正文后重算子卡锚点：锚定的文字被删掉就不画',()=>{
  const db=repo();
  try{
    const folder=db.create({kind:'folder',title:'资料'}).node;
    const parent=db.create({kind:'topic',parentId:folder.id,content:'甲甲 乙乙'}).node;
    const child=db.create({kind:'material',parentId:parent.id,from:0,to:2,revision:parent.revision}).node;

    const current=db.getNode(parent.id);
    db.writeSyncedNode({...current,content:'乙乙',answer:''},current);

    assert.equal(db.getNode(child.id).anchor,null,'定位不到就不画');
  }finally{db.close();}
});

test('同步写回答案区正文时只重算答案区锚点',()=>{
  const db=repo();
  try{
    const folder=db.create({kind:'folder',title:'资料'}).node;
    const parent=db.create({kind:'topic',parentId:folder.id,content:'题目',answer:'甲 乙'}).node;
    const child=db.create({kind:'material',parentId:parent.id,from:2,to:3,section:'answer',revision:parent.revision}).node;

    const current=db.getNode(parent.id);
    db.writeSyncedNode({...current,content:'题目',answer:'甲 乙 丙'},current);

    const anchor=db.getNode(child.id).anchor;
    assert.ok(anchor);
    assert.equal(anchor.section,'answer');
    assert.deepEqual(anchor.ranges,[{start:2,end:3}],'答案区追加文字不影响前面的区间');
  }finally{db.close();}
});
