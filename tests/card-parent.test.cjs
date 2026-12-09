const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,mkdirSync}=require('node:fs'),os=require('node:os');
const {join}=require('node:path');
const {Repository}=require('../dist/storage-test.cjs');
const parentDir=os.tmpdir();mkdirSync(parentDir,{recursive:true});
function repo(){return new Repository(mkdtempSync(join(parentDir,'db-parent-')));}

test('拖到卡片上只改父子级：父卡正文不变、子卡正文与锚点都不动',()=>{
  const db=repo();
  try{
    const folder=db.create({kind:'folder',title:'资料'}).node;
    const target=db.create({kind:'topic',parentId:folder.id,content:'父卡正文'}).node;
    const child=db.create({kind:'material',parentId:folder.id,content:'子卡正文'}).node;
    db.move(child.id,target.id,undefined,undefined,true);
    assert.equal(db.getNode(child.id).parentId,target.id);
    assert.equal(db.getNode(child.id).content,'子卡正文','子卡正文原样');
    assert.equal(db.getNode(target.id).content,'父卡正文','父卡正文不追加');
    assert.equal(db.getNode(child.id).anchor,null,'不会顺手建锚点');
  }finally{db.close();}
});

test('文件夹不能拖进卡片：只能文件夹与文件夹之间',()=>{
  const db=repo();
  try{
    const folder=db.create({kind:'folder',title:'资料'}).node;
    const card=db.create({kind:'topic',parentId:folder.id,content:'正文'}).node;
    const other=db.create({kind:'folder',title:'另一个'}).node;
    assert.throws(()=>db.move(other.id,card.id,undefined,undefined,true),/只能移动到文件夹里/);
    db.move(other.id,folder.id);
    assert.equal(db.getNode(other.id).parentId,folder.id);
  }finally{db.close();}
});

test('不能把卡片拖到自己的下级',()=>{
  const db=repo();
  try{
    const folder=db.create({kind:'folder',title:'资料'}).node;
    const top=db.create({kind:'topic',parentId:folder.id,content:'上层'}).node;
    const mid=db.create({kind:'topic',parentId:top.id,content:'中层'}).node;
    assert.throws(()=>db.move(top.id,mid.id,undefined,undefined,true),/自身或自己的下级/);
  }finally{db.close();}
});

test('文件夹可以建在最外层（没有父级）',()=>{
  const db=repo();
  try{
    const root=db.create({kind:'folder',title:'外层文件夹',parentId:null}).node;
    assert.equal(root.parentId,null);
    assert.deepEqual(db.query('SELECT id FROM nodes WHERE parent_id IS NULL AND deleted_at IS NULL').all().map(row=>row.id),[root.id]);
  }finally{db.close();}
});

test('新建父级/同级卡片：锚点指向原来的卡，父级另算',()=>{
  const db=repo();
  try{
    const folder=db.create({kind:'folder',title:'资料'}).node;
    const source=db.create({kind:'topic',parentId:folder.id,content:'质量分数是什么',title:'源卡'}).node;
    // 同级：父级还是资料夹，锚点来自源卡
    const sibling=db.create({kind:'material',parentId:folder.id,content:'质量分数',
      from:0,to:4,section:'question',revision:source.revision,sourceId:source.id}).node;
    assert.equal(sibling.parentId,folder.id);
    assert.equal(sibling.content,'质量分数','选区成为正文');
    assert.equal(sibling.sourceId,source.id,'锚点来源是源卡而不是父级');
    assert.equal(sibling.anchor.quote,'质量分数');
    assert.deepEqual(db.anchors(source.id).map(row=>row.id),[sibling.id],'高亮画在源卡里');
    // 父级：新卡挂在资料夹下，源卡随后搬进新卡
    const parent=db.create({kind:'topic',parentId:folder.id,content:'质量分数是什么',
      from:0,to:7,section:'question',revision:source.revision,sourceId:source.id}).node;
    db.move(source.id,parent.id,undefined,undefined,true);
    assert.equal(db.getNode(source.id).parentId,parent.id);
    assert.equal(parent.sourceId,source.id);
    assert.deepEqual(db.anchors(source.id).map(row=>row.id).sort(),[parent.id,sibling.id].sort());
  }finally{db.close();}
});
