const test = require('node:test');
const assert = require('node:assert/strict');
const {mkdtempSync,rmSync}=require('node:fs');
const {join}=require('node:path');
const os=require('node:os');
const {Repository}=require('../dist/storage-test.cjs');

test('锚点锁文字：插入不扩张、内部插入断两段、删字只缩、删光丢弃', () => {
  const dir=mkdtempSync(join(os.tmpdir(),'anchor-remap-'));
  const db=new Repository(join(dir,'library'));
  try{
    const folder=db.create({kind:'folder',title:'资料'}).node;
    const parent=db.create({kind:'topic',parentId:folder.id,title:'材料'}).node;
    const base='第一段。第二段。第三段。';
    db.save({id:parent.id,revision:0,content:base,answer:''});
    const child=db.create({kind:'material',parentId:parent.id,title:'摘录'}).node;
    db.query('UPDATE nodes SET anchor=? WHERE id=?').run(JSON.stringify({
      quote:'第二段',prefix:'第一段。',suffix:'。第三段。',start:base.indexOf('第二段'),highlight:'extract',nodeId:child.id,
    }),child.id);
    const anchor=()=>{const row=db.query('SELECT anchor FROM nodes WHERE id=?').get(child.id).anchor;return row?JSON.parse(String(row)):null;};
    const save=text=>db.save({id:parent.id,revision:db.getNode(parent.id).revision,content:text,answer:''});

    // 1）区间内部插入：断成两段，插入的字不算高亮
    save('第一段。第X二段。第三段。');
    assert.deepEqual(anchor().ranges,[{start:4,end:5},{start:6,end:8}],'区间内部插入应断成两段');
    assert.equal(anchor().quote,'第二段','quote 仍把两段文字拼起来');
    assert.equal(anchor().start,4,'起点不动');

    // 2）正好插在终点：不扩张，新字算区间外（多段时取最后一段的终点）
    const current=anchor(),lastRange=current.ranges[current.ranges.length-1],endPos=lastRange.end;
    const text=db.getNode(parent.id).content;
    save(text.slice(0,endPos)+'X'+text.slice(endPos));
    assert.equal(anchor().quote,current.quote,'终点处插入不扩张');

    // 3）删掉区间里一个字：跟着缩
    const inner=anchor(),innerText=db.getNode(parent.id).content;
    save(innerText.slice(0,inner.start)+innerText.slice(inner.start+1));
    assert.equal(anchor().quote.length,inner.quote.length-1,'区间内删字应收缩');

    // 4）在区间起点之前插入：整体右移，新字不并入
    const before=anchor(),beforeText=db.getNode(parent.id).content;
    save(beforeText.slice(0,before.start)+'Y'+beforeText.slice(before.start));
    assert.equal(anchor().quote,before.quote,'起点前插入不并入');
    assert.equal(anchor().start,before.start+1,'起点跟着右移');

    // 5）把区间删光：锚点丢弃
    const gone=anchor(),goneText=db.getNode(parent.id).content;
    save(goneText.slice(0,gone.start)+goneText.slice(gone.start+gone.quote.length));
    assert.equal(anchor(),null,'区间被删光时锚点应丢弃');
  }finally{
    try{db.close();}catch{}
    try{rmSync(dir,{recursive:true,force:true});}catch{}
  }
});

test('段落开头按回车：区间不扩张，只是整体右移（边界交给拖棍）', () => {
  const dir=mkdtempSync(join(os.tmpdir(),'anchor-enter-'));
  const db=new Repository(join(dir,'library'));
  try{
    const folder=db.create({kind:'folder',title:'资料'}).node;
    const parent=db.create({kind:'topic',parentId:folder.id,title:'材料'}).node;
    const base='第一段。\n第二段。';
    db.save({id:parent.id,revision:0,content:base,answer:''});
    const child=db.create({kind:'material',parentId:parent.id,title:'摘录'}).node;
    db.query('UPDATE nodes SET anchor=? WHERE id=?').run(JSON.stringify({
      quote:'第二段',prefix:'第一段。\n',suffix:'。',start:base.indexOf('第二段'),highlight:'extract',nodeId:child.id,
    }),child.id);
    const read=()=>JSON.parse(String(db.query('SELECT anchor FROM nodes WHERE id=?').get(child.id).anchor));

    db.save({id:parent.id,revision:1,content:'第一段。\n\n第二段。',answer:''});
    assert.equal(read().quote,'第二段','回车不扩张区间');
    assert.equal(read().start,base.indexOf('第二段')+1,'整体右移一位');
  }finally{
    try{db.close();}catch{}
    try{rmSync(dir,{recursive:true,force:true});}catch{}
  }
});

test('setAnchor：拖棍按行改区间，重算 quote 与 start', () => {
  const dir=mkdtempSync(join(os.tmpdir(),'anchor-set-'));
  const db=new Repository(join(dir,'library'));
  try{
    const folder=db.create({kind:'folder',title:'资料'}).node;
    const parent=db.create({kind:'topic',parentId:folder.id,title:'材料'}).node;
    const base='第一行。\n第二行。\n第三行。';
    db.save({id:parent.id,revision:0,content:base,answer:''});
    const child=db.create({kind:'material',parentId:parent.id,title:'摘录'}).node;
    db.query('UPDATE nodes SET anchor=? WHERE id=?').run(JSON.stringify({
      quote:'第二行。',prefix:'第一行。\n',suffix:'\n第三行。',start:base.indexOf('第二行'),highlight:'extract',nodeId:child.id,
    }),child.id);

    const first=base.indexOf('第二行'),third=base.indexOf('第三行。')+'第三行。'.length;
    const result=db.setAnchor({id:child.id,from:first,to:third});
    assert.equal(result.start,first,'起点按传入位置');
    assert.equal(result.quote,'第二行。\n第三行。','区间应覆盖到新的终点');

    assert.throws(()=>db.setAnchor({id:child.id,from:first,to:first}),/锚点区间为空/);
  }finally{
    try{db.close();}catch{}
    try{rmSync(dir,{recursive:true,force:true});}catch{}
  }
});
