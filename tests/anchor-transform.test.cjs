const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,mkdirSync}=require('node:fs'),os=require('node:os');
const {join}=require('node:path');
const {Repository,transformRanges}=require('../dist/storage-test.cjs');
const parentDir=os.tmpdir();mkdirSync(parentDir,{recursive:true});
const repo=()=>new Repository(mkdtempSync(join(parentDir,'db-range-')));

test('按编辑事务搬移区间：插入不并入、删除即消失、拆分与合并自然发生',()=>{
  // 原文 ABCDEF，锚点 [0,6)，在位置 3 插入 "xx"
  assert.deepEqual(transformRanges([{start:0,end:6}],[{fromA:3,toA:3,fromB:3,toB:5}]),[{start:0,end:3},{start:5,end:8}]);
  // 删除 [1,3)：只剩两侧，且贴在一起后合并
  assert.deepEqual(transformRanges([{start:0,end:6}],[{fromA:1,toA:3,fromB:1,toB:1}]),[{start:0,end:4}]);
  // 整段删除：[0,6) 全没了
  assert.deepEqual(transformRanges([{start:0,end:6}],[{fromA:0,toA:6,fromB:0,toB:0}]),[]);
  // 区间前插入：整体右移
  assert.deepEqual(transformRanges([{start:2,end:4}],[{fromA:0,toA:0,fromB:0,toB:2}]),[{start:4,end:6}]);
  // 区间末尾插入：不并入
  assert.deepEqual(transformRanges([{start:2,end:4}],[{fromA:4,toA:4,fromB:4,toB:6}]),[{start:2,end:4}]);
});

test('一次事务里有多个变化时按新坐标定位：加粗/取消加粗不把区间撑长',()=>{
  // 「并已知溶剂摩尔质量为」里把 [5,9)「摩尔质量」包成 **：两处插入，fromB/toB 已是新正文坐标
  assert.deepEqual(transformRanges([{start:5,end:9}],
    [{fromA:5,toA:5,fromB:5,toB:7},{fromA:9,toA:9,fromB:11,toB:13}]),[{start:7,end:11}]);
  // 整段都带高亮：中间被定界符断开，两段各自跟着文字走，都不多吃字符
  assert.deepEqual(transformRanges([{start:0,end:11}],
    [{fromA:5,toA:5,fromB:5,toB:7},{fromA:9,toA:9,fromB:11,toB:13}]),
  [{start:0,end:5},{start:7,end:11},{start:13,end:15}]);
  // 取消加粗：删掉两处 ** 后区间回到原字符上
  assert.deepEqual(transformRanges([{start:7,end:11}],
    [{fromA:5,toA:7,fromB:5,toB:5},{fromA:11,toA:13,fromB:9,toB:9}]),[{start:5,end:9}]);
});

test('保存时带上的锚点区间优先于按正文差异重算',()=>{
  const db=repo();
  try{
    const folder=db.create({kind:'folder',title:'资料'}).node;
    const parent=db.create({kind:'topic',parentId:folder.id,content:'甲段内容 乙段内容'}).node;
    const child=db.create({kind:'material',parentId:parent.id,from:0,to:4,revision:parent.revision}).node;
    // 编辑器把锚点搬到后半段（模拟用户用编辑事务搬移的结果）
    db.save({id:parent.id,revision:db.getNode(parent.id).revision,content:'甲段内容 乙段内容',answer:'',
      anchors:[{id:child.id,section:'question',ranges:[{start:5,end:9}]}]});
    const anchor=db.getNode(child.id).anchor;
    assert.deepEqual(anchor.ranges,[{start:5,end:9}]);
    assert.equal(anchor.quote,'乙段内容');
  }finally{db.close();}
});

test('区间越界会被裁掉，全空则删掉锚点',()=>{
  const db=repo();
  try{
    const folder=db.create({kind:'folder',title:'资料'}).node;
    const parent=db.create({kind:'topic',parentId:folder.id,content:'甲段内容 乙段内容'}).node;
    const child=db.create({kind:'material',parentId:parent.id,from:0,to:4,revision:parent.revision}).node;
    db.save({id:parent.id,revision:db.getNode(parent.id).revision,content:'短',answer:'',
      anchors:[{id:child.id,section:'question',ranges:[{start:0,end:99}]}]});
    assert.deepEqual(db.getNode(child.id).anchor.ranges,[{start:0,end:1}]);
    db.save({id:parent.id,revision:db.getNode(parent.id).revision,content:'短',answer:'',
      anchors:[{id:child.id,section:'question',ranges:[{start:5,end:9}]}]});
    assert.equal(db.getNode(child.id).anchor,null);
  }finally{db.close();}
});

test('text undo restores deleted child and directed anchors without overwriting an independently moved highlight',()=>{
  const db=repo();
  try{
    const folder=db.create({kind:'folder',title:'Deck'}).node;
    const original='DEF -- copy DEF -- other';
    const edited=original.slice(3);
    const source=db.create({kind:'cloze',parentId:folder.id,content:'Question',answer:original}).node;
    const create=()=>{
      const {node}=db.create({kind:'material',parentId:source.id,content:'DEF'});
      db.setAnchor({id:node.id,from:0,to:3,revision:source.revision,section:'answer'});
      return node;
    };
    const child=create(), moved=create();
    db.setDirectedHighlight({sourceId:source.id,targetId:child.id,from:0,to:3,revision:source.revision,section:'answer'});
    const read=()=>db.anchors(source.id).map(({id,anchor})=>({id,type:anchor.highlight,ranges:anchor.ranges,section:anchor.section}));
    const targets=[{id:child.id},{id:child.id,directed:true},{id:moved.id}];
    const save=(answer,anchors)=>db.save({id:source.id,revision:db.getNode(source.id).revision,content:source.content,answer,anchors});
    assert.equal(read().length,3);
    save(edited,targets.map(entry=>({...entry,section:'answer',ranges:[]})));
    assert.deepEqual(read(),[]);
    const at=edited.indexOf('DEF');
    db.setAnchor({id:moved.id,from:at,to:at+3,section:'answer',sourceId:source.id,sourceRevision:db.getNode(source.id).revision});
    save(original,targets.map(entry=>({...entry,section:'answer',expected:[],ranges:[{start:0,end:3}]})));
    assert.deepEqual(read().filter(item=>item.id===child.id).map(({type,ranges,section})=>({type,ranges,section})),[
      {type:'extract',ranges:[{start:0,end:3}],section:'answer'},
      {type:'related',ranges:[{start:0,end:3}],section:'answer'},
    ]);
    const independentlyMoved=read().find(item=>item.id===moved.id);
    assert.deepEqual(independentlyMoved.ranges,[{start:at+3,end:at+6}]);
    assert.equal(independentlyMoved.section,'answer');
    assert.equal(db.query("SELECT count(*) n FROM memory_events WHERE scope='relation'").get().n,2);
  }finally{db.close();}
});
