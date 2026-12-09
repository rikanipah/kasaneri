const assert=require('node:assert/strict');
const {test}=require('node:test');
const {mkdtempSync,mkdirSync}=require('node:fs'),os=require('node:os');
const {join,resolve}=require('node:path');
const {CardRelations,Repository}=require('../dist/storage-test.cjs');

test('整库重开：记忆关系、目录与垃圾桶一起原样恢复',()=>{
  const root=os.tmpdir();
  mkdirSync(root,{recursive:true});
  const library=join(mkdtempSync(join(root,'relations-')),'library');
  let db=new Repository(library);
  try{
    const folder=db.create({kind:'folder',parentId:null,title:'数学'}).node;
    const otherFolder=db.create({kind:'folder',parentId:null,title:'日语'}).node;
    const material=db.create({kind:'topic',parentId:folder.id,title:'原文'}).node;
    const parent=db.create({kind:'cloze',parentId:material.id,title:'检测题'}).node;
    const existing=db.create({kind:'topic',parentId:otherFolder.id,title:'相关词汇'}).node;
    db.db.exec('DROP TABLE card_dependency_overrides; DROP TABLE card_relations; PRAGMA user_version=9;');
    db.close();db=new Repository(library);
    assert.equal(db.info().schemaVersion,42);
    assert.equal(db.getNode(parent.id).parentId,material.id);
    const relations=new CardRelations(db);
    const {node:child}=relations.createChild(parent.id,'检测子卡');
    const memory={parentId:parent.id,childId:child.id,kind:'memory'};
    assert.equal(child.parentId,parent.id);
    assert.deepEqual(relations.list(parent.id).map(row=>({...row})),[{...memory,title:'检测子卡'}]);
    assert.deepEqual(relations.list(child.id).map(row=>({...row})),[{...memory,title:'检测题'}]);
    // 1.205：主题也能有记忆树——子卡沿用主题类型
    const topicChild=relations.createChild(existing.id,'主题子卡').node;
    assert.equal(topicChild.kind,'topic');
    assert.equal(topicChild.parentId,existing.id);
    assert.deepEqual(relations.list(existing.id).map(row=>row.title),['主题子卡']);
    assert.deepEqual(relations.tree(existing.id).roots,[existing.id]);
    assert.deepEqual(relations.tree(existing.id).cards.find(card=>card.id===existing.id).children,[topicChild.id]);
    const extraction=relations.createChild(topicChild.id,'主题下的提取','material').node;
    assert.equal(extraction.kind,'material');
    assert.equal(extraction.parentId,topicChild.id);
    assert.deepEqual(relations.tree(extraction.id).cards.find(card=>card.id===topicChild.id).children,[extraction.id]);
    assert.throws(()=>relations.addRelated(parent.id,parent.id),/另一张/);
    assert.throws(()=>relations.addRelated(parent.id,folder.id),/不存在/);
    assert.ok(relations.search(child.id,'日语/相关').some(row=>row.id===existing.id),'按上级目录也能搜到关联卡片');
    assert.ok(relations.search(child.id,'日语/相关').some(row=>row.id===extraction.id),'末段匹配多个字时也查得到摘录');
    assert.deepEqual(relations.search(child.id,'日语/相关',true),[]);
    const japanese=relations.search(child.id,'日语/').map(card=>card.id);
    assert.ok(japanese.includes(existing.id)&&japanese.includes(topicChild.id));
    assert.deepEqual(relations.search(child.id,'日语/%_'),[]);
    assert.equal(relations.addRelated(child.id,existing.id),true);
    assert.equal(relations.addRelated(child.id,existing.id),false);
    assert.equal(relations.addRelated(child.id,parent.id),true);
    assert.equal(relations.addRelated(parent.id,child.id),false);
    assert.equal(relations.list(parent.id).some(relation=>relation.kind==='related'),true);
    db.move(child.id,otherFolder.id);
    assert.equal(db.getNode(child.id).parentId,otherFolder.id);
    // 目录树搬家不动记忆关系（两棵树独立）：手动记忆上级还在
    assert.equal(relations.list(child.id).find(relation=>relation.kind==='memory').parentId,parent.id);
    db.remove(parent.id);
    assert.deepEqual(relations.list(child.id).map(relation=>relation.title),['相关词汇']);
    db.trashRestore(parent.id);
    assert.equal(relations.list(child.id).find(relation=>relation.kind==='memory').title,'检测题');
    assert.equal(relations.remove(child.id,memory),true);
    assert.ok(db.getNode(child.id));
    db.remove(parent.id);db.trashPurge(parent.id);
    assert.equal(db.query('SELECT count(*) AS n FROM card_relations').get().n,3);
    assert.deepEqual(db.query('PRAGMA foreign_key_check').all(),[]);
  }finally{db.close();}
});

test('记忆树只围绕聚焦卡：父级 / 子级 / 同级（并列）/ 关联卡，不做多级嵌套',()=>{
  const root=os.tmpdir();
  mkdirSync(root,{recursive:true});
  const db=new Repository(join(mkdtempSync(join(root,'memory-tree-')),'library'));
  try{
    const folder=db.create({kind:'folder',parentId:null,title:'科目'}).node;
    const destination=db.create({kind:'folder',parentId:null,title:'资料'}).node;
    const parent=db.create({kind:'cloze',parentId:folder.id,title:'基础'}).node;
    const linked=db.create({kind:'topic',parentId:destination.id,title:'参考材料'}).node;
    const relations=new CardRelations(db);
    const child=relations.createChild(parent.id,'定理').node;
    const sibling=relations.createChild(parent.id,'公式').node;   // 手动挂在 parent 下 = 聚焦卡的并列
    const leaf=relations.createChild(child.id,'练习').node;        // 聚焦卡的子级（手动）
    relations.addRelated(child.id,linked.id);
    const native=db.create({kind:'material',parentId:child.id,title:'目录子卡'}).node;  // 聚焦卡的子级（目录）

    const tree=relations.tree(child.id);
    const cards=new Map(tree.cards.map(card=>[card.id,card]));
    assert.deepEqual(tree.roots,[parent.id],'根＝聚焦卡的目录父级');
    // 父级这一行下面只有两层：聚焦卡自己 + 同级（并列），不再往下嵌套
    assert.deepEqual(new Set(cards.get(parent.id).children),new Set([child.id,sibling.id]));
    assert.deepEqual(cards.get(parent.id).related,[]);
    assert.deepEqual(new Set(cards.get(child.id).children),new Set([leaf.id]),'子级＝手动记忆子卡（目录子卡不再带入）');
    assert.deepEqual(cards.get(child.id).memoryChildren,[leaf.id]);
    assert.deepEqual(cards.get(child.id).related.map(row=>({...row})),[{id:linked.id,title:linked.title,kind:'topic'}]);
    assert.ok(cards.has(sibling.id),'同级要在树里');
    assert.equal(cards.has(linked.id),true,'关联卡会单独占一行（↗）');
    assert.equal(cards.has(parent.id),true);
    assert.equal(cards.has(folder.id),false,'文件夹不进记忆树');

    // 以子卡的子卡（孙级）为焦点：只显示它自己这一层，不再往上搬两层
    // 目录子卡不进记忆树：它以自己为焦点时只看手动的记忆关系
    const nativeTree=relations.tree(native.id);
    assert.deepEqual(nativeTree.roots,[native.id],'记忆树独立：不显示目录父级');
    assert.equal(nativeTree.cards.some(card=>card.id===parent.id),false);

    // 没有父级时照样能并列：手动挂在「无父级的聚焦卡」下 = 子级，同级只在有父级时出现
    const orphan=db.create({kind:'topic',parentId:folder.id,title:'无父级卡'}).node;
    assert.deepEqual(relations.tree(orphan.id).roots,[orphan.id]);

    // 目录树搬家不动记忆树：手动记忆上级优先，根还是它
    db.move(child.id,destination.id);
    const moved=relations.tree(child.id);
    assert.deepEqual(moved.roots,[parent.id],'手动记忆上级优先于新的目录父级');
    assert.equal(moved.cards.some(card=>card.id===parent.id),true);

    // 关联卡删/加
    assert.equal(relations.remove(linked.id,{parentId:linked.id,childId:child.id,kind:'related'}),true);
    assert.deepEqual(relations.tree(child.id).cards.find(card=>card.id===child.id).related,[]);
    assert.equal(relations.addRelated(child.id,sibling.id),true);
    assert.deepEqual(relations.tree(child.id).cards.find(card=>card.id===child.id).related.map(row=>({...row})),
      [{id:sibling.id,title:sibling.title,kind:sibling.kind}]);
    assert.equal(relations.remove(child.id,{parentId:child.id,childId:sibling.id,kind:'related'}),true);

    // 删掉记忆关系：记忆树里就不再有这张子卡（目录树不受影响）
    assert.equal(relations.remove(leaf.id,{parentId:child.id,childId:leaf.id,kind:'memory'}),true);
    const afterRemoval=relations.tree(child.id).cards.find(card=>card.id===child.id);
    assert.equal(afterRemoval.children.includes(leaf.id),false);
    assert.deepEqual(afterRemoval.memoryChildren,[]);
    // 记忆树独立：目录上 leaf 在 parent 下级，记忆上反过来挂也不成环
    assert.equal(relations.addMemoryChild(leaf.id,parent.id),true);
    assert.equal(relations.addMemoryChild(child.id,sibling.id),true);
    assert.ok(relations.tree(child.id).cards.find(card=>card.id===child.id).memoryChildren.includes(sibling.id));
    assert.throws(()=>relations.addMemoryChild(sibling.id,child.id),/不能互为子卡片/);
    assert.equal(relations.addMemoryChild(child.id,sibling.id),false);
    assert.equal(db.getNode(sibling.id).parentId,parent.id);
    relations.addRelated(child.id,linked.id);
    assert.equal(relations.removeAll(child.id),4);
    assert.deepEqual(relations.list(child.id),[]);
    assert.equal(db.getNode(leaf.id).parentId,child.id);
  }finally{db.close();}
});

test('schema 22：关联行加定向高亮两列，未命名主题按正文改名',()=>{
  const root=os.tmpdir();
  mkdirSync(root,{recursive:true});
  const library=join(mkdtempSync(join(root,'schema22-')),'library');
  let db=new Repository(library);
  try{
    const folder=db.create({kind:'folder',parentId:null,title:'日语'}).node;
    const unnamed=db.create({kind:'topic',parentId:folder.id,title:'未命名主题',content:'  动词  活用  '}).node;
    const empty=db.create({kind:'topic',parentId:folder.id,title:'未命名主题'}).node;
    const named=db.create({kind:'topic',parentId:folder.id,title:'手动名字',content:'别动我'}).node;
    // 退回 21 版的样子：没有定向高亮两列
    db.db.exec('ALTER TABLE card_relations DROP COLUMN source_id;ALTER TABLE card_relations DROP COLUMN anchor;PRAGMA user_version=21;');
    db.close();db=new Repository(library);
    assert.equal(db.info().schemaVersion,42);
    const columns=new Set(db.query('PRAGMA table_info(card_relations)').all().map(row=>row.name));
    assert.ok(columns.has('source_id')&&columns.has('anchor'));
    assert.equal(db.getNode(unnamed.id).title,'动词 活用');
    assert.equal(db.getNode(empty.id).title,'未命名主题','正文为空时保持默认名');
    assert.equal(db.getNode(named.id).title,'手动名字','手动改过的名字不覆盖');
  }finally{try{db.close();}catch{}}
});

test('定向相关卡片：高亮挂在关联行上，跟着来源正文搬移，关联移除后一起消失',()=>{
  const root=os.tmpdir();
  mkdirSync(root,{recursive:true});
  const db=new Repository(join(mkdtempSync(join(root,'directed-')),'library'));
  try{
    const folder=db.create({kind:'folder',parentId:null,title:'日语'}).node;
    const source=db.create({kind:'topic',parentId:folder.id,title:'原文',content:'彼の失敗を笑う'}).node;
    const target=db.create({kind:'topic',parentId:folder.id,title:'相关卡片'}).node;
    db.setDirectedHighlight({sourceId:source.id,targetId:target.id,from:0,to:2,section:'question',revision:source.revision});
    let anchors=db.anchors(source.id);
    assert.equal(anchors.length,1);
    assert.equal(anchors[0].id,target.id);
    assert.equal(anchors[0].anchor.quote,'彼の');
    assert.equal(anchors[0].anchor.highlight,'related');
    assert.equal(anchors[0].anchor.nodeId,target.id,'Ctrl+点击要跳到目标卡');
    assert.equal(db.getNode(target.id).anchor,null,'目标卡自己的锚点不受影响');
    assert.equal(db.getNode(target.id).sourceId,null,'目标卡的上级关系不受影响');
    const relations=new CardRelations(db);
    assert.ok(relations.list(source.id).some(row=>row.kind==='related'&&(row.childId===target.id||row.parentId===target.id)),
      '同时进记忆树的关联 '+JSON.stringify({source:source.id,target:target.id,
        relations:relations.list(source.id),raw:db.query('SELECT * FROM card_relations').all()}));
    // 在来源正文前面插字：高亮区间跟着搬
    db.save({id:source.id,revision:db.getNode(source.id).revision,content:'AB彼の失敗を笑う',answer:''});
    anchors=db.anchors(source.id);
    assert.equal(anchors[0].anchor.quote,'彼の');
    assert.deepEqual(anchors[0].anchor.ranges,[{start:2,end:4}]);
    // 高亮的文字被删光：只清高亮，关联留着
    db.save({id:source.id,revision:db.getNode(source.id).revision,content:'AB失敗を笑う',answer:''});
    assert.deepEqual(db.anchors(source.id),[]);
    assert.ok(relations.list(source.id).some(row=>row.kind==='related'));
    // 删除高亮：只清这一段，关联卡片留着
    db.setDirectedHighlight({sourceId:source.id,targetId:target.id,from:0,to:2,section:'question',revision:db.getNode(source.id).revision});
    assert.equal(db.anchors(source.id).length,1);
    assert.equal(db.removeHighlight({id:target.id,sourceId:source.id}),true);
    assert.deepEqual(db.anchors(source.id),[]);
    assert.ok(relations.list(source.id).some(row=>row.kind==='related'),'删除高亮不动关联');
    assert.equal(db.removeHighlight({id:target.id,sourceId:source.id}),false,'没有高亮时删不到东西');
    // 重新定向再移除关联：高亮和关联一起消失
    db.setDirectedHighlight({sourceId:source.id,targetId:target.id,from:0,to:2,section:'question',revision:db.getNode(source.id).revision});
    assert.equal(db.anchors(source.id).length,1);
    const relation={parentId:[source.id,target.id].sort()[0],childId:[source.id,target.id].sort()[1],kind:'related'};
    assert.equal(relations.remove(source.id,relation),true);
    assert.deepEqual(db.anchors(source.id),[]);
    assert.deepEqual(relations.list(source.id),[]);
  }finally{db.close();}
});

test('删除高亮：子卡锚点清空，卡片本身留着',()=>{
  const root=os.tmpdir();
  mkdirSync(root,{recursive:true});
  const db=new Repository(join(mkdtempSync(join(root,'remove-highlight-')),'library'));
  try{
    const folder=db.create({kind:'folder',parentId:null,title:'日语'}).node;
    const source=db.create({kind:'topic',parentId:folder.id,title:'原文',content:'彼の失敗を笑う'}).node;
    const child=db.create({kind:'cloze',parentId:source.id,title:'题',content:'彼の'}).node;
    db.setAnchor({id:child.id,from:0,to:2,sourceId:source.id,sourceRevision:source.revision});
    assert.equal(db.anchors(source.id).length,1);
    assert.equal(db.removeHighlight({id:child.id}),true);
    assert.deepEqual(db.anchors(source.id),[]);
    assert.ok(db.getNode(child.id),'卡片本身不被删除');
    assert.equal(db.removeHighlight({id:child.id}),false);
  }finally{db.close();}
});

test('schema 23→25：自动标题最终上限 40 字（正文改过也认、被压到 20 的补回 40），手动名不动',()=>{
  const root=os.tmpdir();
  mkdirSync(root,{recursive:true});
  const library=join(mkdtempSync(join(root,'schema23-')),'library');
  let db=new Repository(library);
  try{
    const folder=db.create({kind:'folder',parentId:null,title:'日语'}).node;
    const long='很长'.repeat(30);
    const auto=db.create({kind:'topic',parentId:folder.id,title:'占位',content:long}).node;
    const manual=db.create({kind:'topic',parentId:folder.id,title:'占位',content:long}).node;
    const cloze=db.create({kind:'cloze',parentId:folder.id,title:'占位',content:'问',answer:long}).node;
    const edited=db.create({kind:'material',parentId:folder.id,title:'占位',content:long}).node;
    const restored=db.create({kind:'topic',parentId:folder.id,title:'占位',content:long}).node;
    // 模拟旧版自动标题：正文前 100 字
    db.query('UPDATE nodes SET title=? WHERE id=?').run(Array.from(long).slice(0,100).join(''),auto.id);
    db.query('UPDATE nodes SET title=? WHERE id=?').run('我自己起的名字不动它',manual.id);
    db.query('UPDATE nodes SET title=? WHERE id=?').run('检测 · '+Array.from(long).slice(0,100).join(''),cloze.id);
    // 标题来自正文开头、但正文后来又被追加过
    db.query('UPDATE nodes SET title=? WHERE id=?').run(Array.from(long).slice(0,100).join(''),edited.id);
    db.query('UPDATE nodes SET content=? WHERE id=?').run(long+' 后面又补了一句',edited.id);
    // 已经按 20 字压过一次的自动标题，要补回 40 字
    db.query('UPDATE nodes SET title=? WHERE id=?').run(Array.from(long).slice(0,20).join(''),restored.id);
    db.db.exec('PRAGMA user_version=24;');
    db.close();db=new Repository(library);
    assert.equal(db.info().schemaVersion,42);
    const forty=Array.from(long).slice(0,40).join('');
    assert.equal(db.getNode(auto.id).title,forty);
    assert.equal(db.getNode(manual.id).title,'我自己起的名字不动它');
    // 26 版硬截 40 字、27 版把「检测 · 」自动标题改成按正文命名：这张检测卡的正文是「问」，标题也就是「问」
    assert.equal(db.getNode(cloze.id).title,'问');
    assert.equal(db.getNode(edited.id).title,forty);
    assert.equal(db.getNode(restored.id).title,forty);
  }finally{try{db.close();}catch{}}
});


test('记忆树拖动：只改记忆关系、目录树不动，手动关系优先显示',()=>{
  const library=join(mkdtempSync(join(os.tmpdir(),'memory-move-')),'library');
  const db=new Repository(library);
  try{
    const folder=db.create({kind:'folder',parentId:null,title:'物理'}).node;
    const a=db.create({kind:'topic',parentId:folder.id,title:'A'}).node;
    const b=db.create({kind:'topic',parentId:a.id,title:'B'}).node;
    const c=db.create({kind:'topic',parentId:folder.id,title:'C'}).node;
    const relations=new CardRelations(db);
    // 拖到 c 上：记忆关系换成 c→b，目录里 b 还挂在 a 下面（两棵树独立）
    assert.equal(relations.moveMemoryChild(b.id,c.id).changed,true);
    assert.equal(db.getNode(b.id).parentId,a.id);
    assert.deepEqual(relations.tree(c.id).cards.find(card=>card.id===c.id).children,[b.id]);
    // 手动关系优先：a 的目录子卡 b 不再出现在 a 下面
    assert.equal(relations.tree(a.id).cards.find(card=>card.id===a.id).children.includes(b.id),false);
    // 已经在目标下面：不动也不报错
    assert.equal(relations.moveMemoryChild(b.id,c.id).changed,false);
    // 记忆树独立：目录上的父子关系不参与成环，记忆上把 a 搬到 b 下是允许的
    assert.equal(relations.moveMemoryChild(a.id,b.id).changed,true);
    assert.equal(db.getNode(a.id).parentId,folder.id);
    assert.deepEqual(relations.tree(b.id).cards.find(card=>card.id===b.id).children,[a.id]);
    assert.throws(()=>relations.moveMemoryChild(b.id,b.id),/另一张/);
    // 摘掉这条记忆关系：记忆树里就不再有 b（目录树里 b 仍挂在 a 下，但记忆树独立）
    assert.equal(relations.remove(b.id,{parentId:c.id,childId:b.id,kind:'memory'}),true);
    assert.equal(relations.tree(a.id).cards.find(card=>card.id===a.id).children.includes(b.id),false);
    assert.equal(db.getNode(b.id).parentId,a.id);
  } finally{db.close();}
});

test('记忆树：关联卡只带出自己，不展开它的其它记忆分支',()=>{
  const library=join(mkdtempSync(join(os.tmpdir(),'memory-related-')),'library');
  const db=new Repository(library);
  try{
    const folder=db.create({kind:'folder',parentId:null,title:'F'}).node;
    const parent=db.create({kind:'topic',parentId:folder.id,title:'P'}).node;
    const current=db.create({kind:'topic',parentId:folder.id,title:'CUR'}).node;
    const side=db.create({kind:'topic',parentId:folder.id,title:'SIDE'}).node;
    const grand=db.create({kind:'topic',parentId:folder.id,title:'GRAND'}).node;
    const kid=db.create({kind:'topic',parentId:folder.id,title:'KID'}).node;
    const relations=new CardRelations(db);
    relations.addMemoryChild(parent.id,current.id);
    relations.addRelated(parent.id,current.id);
    relations.addMemoryChild(parent.id,side.id);
    relations.addMemoryChild(side.id,grand.id);
    relations.addMemoryChild(current.id,kid.id);
    const rows=relations.tree(current.id).rows;
    // 同级 SIDE 仍可查看，才可从另一端看到对称关系；其下级 GRAND 不带入。
    assert.deepEqual(rows.map(row=>row.title),['P','CUR','KID','SIDE']);
    assert.deepEqual(rows.map(row=>row.depth),[0,1,2,1]);
    assert.equal(rows[3].role,'sibling');
    assert.equal(relations.tree(side.id).rows.find(row=>row.id===current.id).role,'sibling');
    assert.equal(rows[0].arrow,true);
    assert.equal(rows[1].role,'current');
  } finally{db.close();}
});

test('记忆树下缘拖到自己的子级：与子级互换，其他子级进一级，可撤回',()=>{
  const library=join(mkdtempSync(join(os.tmpdir(),'memory-swap-')),'library');
  const db=new Repository(library);
  try{
    const folder=db.create({kind:'folder',parentId:null,title:'F'}).node;
    const mk=(title)=>db.create({kind:'topic',parentId:folder.id,title}).node;
    const g=mk('G'),p=mk('P'),c=mk('C'),x=mk('X'),y=mk('Y');
    const relations=new CardRelations(db);
    relations.addMemoryChild(g.id,p.id);
    relations.addMemoryChild(p.id,c.id);
    relations.addMemoryChild(p.id,x.id);
    relations.addMemoryChild(c.id,y.id);
    const titles=new Map([g,p,c,x,y].map(node=>[node.id,node.title]));
    const memory=()=>db.query("SELECT parent_id,child_id FROM card_relations WHERE kind='memory'")
      .all().map(row=>`${titles.get(row.parent_id)}->${titles.get(row.child_id)}`).sort();
    assert.deepEqual(memory(),['C->Y','G->P','P->C','P->X']);
    const result=relations.dropMemoryChild(p.id,c.id);
    assert.equal(result.swapped,true);
    // C 上移到 G 下面；P 的其他子级 X 也进一级到 G；P 成为 C 的子级
    assert.deepEqual(memory(),['C->P','C->Y','G->C','G->X']);
    relations.restoreMemoryEdges(result.before,result.after);
    assert.deepEqual(memory(),['C->Y','G->P','P->C','P->X']);
    // 撤回前关系又变了：仍按拖动前的快照恢复（多删的边补回来）
    relations.remove(p.id,{parentId:p.id,childId:x.id,kind:'memory'});
    relations.restoreMemoryEdges(result.before,result.after);
    assert.deepEqual(memory(),['C->Y','G->P','P->C','P->X']);
  } finally{db.close();}
});

test('定向关联搜索：只搜目录树直接一级',()=>{
  const library=join(mkdtempSync(join(os.tmpdir(),'memory-scope-')),'library');
  const db=new Repository(library);
  try{
    const folder=db.create({kind:'folder',parentId:null,title:'F'}).node;
    const g=db.create({kind:'topic',parentId:folder.id,title:'G'}).node;
    const p=db.create({kind:'topic',parentId:g.id,title:'P'}).node;
    const c1=db.create({kind:'topic',parentId:p.id,title:'C1'}).node;
    const c2=db.create({kind:'topic',parentId:p.id,title:'C2'}).node;
    const s1=db.create({kind:'topic',parentId:g.id,title:'S1'}).node;
    const s2=db.create({kind:'topic',parentId:g.id,title:'S2'}).node;
    const direct=db.create({kind:'topic',parentId:folder.id,title:'D'}).node;
    const relations=new CardRelations(db);
    const ids=rows=>rows.map(row=>row.id).sort();
    assert.deepEqual(ids(relations.search(p.id,'',false,'parent')),[g.id]);
    assert.deepEqual(ids(relations.search(p.id,'',false,'child')),[c1.id,c2.id].sort());
    assert.deepEqual(ids(relations.search(p.id,'',false,'sibling')),[s1.id,s2.id].sort());
    // 父级是文件夹时没有「父卡」候选；想连爷级要在父卡上再右键
    assert.deepEqual(relations.search(direct.id,'',false,'parent'),[]);
  } finally{db.close();}
});

test('记忆树遇到环也不会无限递归',()=>{
  const library=join(mkdtempSync(join(os.tmpdir(),'memory-cycle-')),'library');
  const db=new Repository(library);
  try{
    const folder=db.create({kind:'folder',parentId:null,title:'F'}).node;
    const a=db.create({kind:'topic',parentId:folder.id,title:'A'}).node;
    const b=db.create({kind:'topic',parentId:folder.id,title:'B'}).node;
    const relations=new CardRelations(db);
    relations.addMemoryChild(a.id,b.id);
    // 绕过校验硬写一条反向边，模拟坏数据
    db.query("INSERT INTO card_relations(parent_id,child_id,kind) VALUES(?,?,'memory')").run(b.id,a.id);
    const rows=relations.tree(a.id).rows;
    assert.ok(rows.length<=2,'有环时每张卡只出现一次');
  } finally{db.close();}
});

test('记忆树上缘：拖子卡到父卡上缘同样互换，可撤回',()=>{
  const library=join(mkdtempSync(join(os.tmpdir(),'memory-parent-swap-')),'library');
  const db=new Repository(library);
  try{
    const folder=db.create({kind:'folder',parentId:null,title:'F'}).node;
    const mk=title=>db.create({kind:'topic',parentId:folder.id,title}).node;
    const g=mk('G'),p=mk('P'),c=mk('C'),x=mk('X');
    const relations=new CardRelations(db);
    relations.addMemoryChild(g.id,p.id);
    relations.addMemoryChild(p.id,c.id);
    relations.addMemoryChild(p.id,x.id);
    const titles=new Map([g,p,c,x].map(node=>[node.id,node.title]));
    const memory=()=>db.query("SELECT parent_id,child_id FROM card_relations WHERE kind='memory'")
      .all().map(row=>`${titles.get(row.parent_id)}->${titles.get(row.child_id)}`).sort();
    // 拖子卡 C 到父卡 P 的上缘：C 上移到 G 下，P 的其他子级 X 也进一级，P 成为 C 的子级
    const result=relations.dropMemoryParent(c.id,p.id);
    assert.equal(result.swapped,true);
    assert.deepEqual(memory(),['C->P','G->C','G->X']);
    relations.restoreMemoryEdges(result.before,result.after);
    assert.deepEqual(memory(),['G->P','P->C','P->X']);
  } finally{db.close();}
});

test('记忆边成环只看记忆树：目录父子不参与',()=>{
  const library=join(mkdtempSync(join(os.tmpdir(),'memory-independent-')),'library');
  const db=new Repository(library);
  try{
    const folder=db.create({kind:'folder',parentId:null,title:'F'}).node;
    const a=db.create({kind:'topic',parentId:folder.id,title:'A'}).node;
    const b=db.create({kind:'topic',parentId:a.id,title:'B'}).node;
    const relations=new CardRelations(db);
    // 目录里 b 是 a 的子卡；记忆里反过来 b 当 a 的父级应当允许（两棵树独立）
    assert.equal(relations.addMemoryChild(b.id,a.id),true);
    // 但记忆里已经 b→a，再 a→b 才是真环，要拦住
    assert.throws(()=>relations.addMemoryChild(a.id,b.id),/循环/);
  } finally{db.close();}
});

test('互换时父卡没有上级：其他子级挂到新父级下，不会从树里消失',()=>{
  const library=join(mkdtempSync(join(os.tmpdir(),'memory-root-swap-')),'library');
  const db=new Repository(library);
  try{
    const folder=db.create({kind:'folder',parentId:null,title:'F'}).node;
    const mk=title=>db.create({kind:'topic',parentId:folder.id,title}).node;
    const p=mk('P'),x=mk('X'),c=mk('C');
    const relations=new CardRelations(db);
    relations.addMemoryChild(p.id,x.id);
    relations.addMemoryChild(x.id,c.id);
    const titles=new Map([p,x,c].map(node=>[node.id,node.title]));
    const memory=()=>db.query("SELECT parent_id,child_id FROM card_relations WHERE kind='memory'")
      .all().map(row=>`${titles.get(row.parent_id)}->${titles.get(row.child_id)}`).sort();
    // P 是根，X 在 P 下，C 在 X 下；拖 P 到 C 下缘互换：
    // C 成为新根，P 到 C 下，X 也挂到 C 下（还可以看见），而不是变成没有边的根
    const result=relations.dropMemoryChild(p.id,c.id);
    assert.equal(result.swapped,true);
    assert.deepEqual(memory(),['C->P','C->X']);
    const rows=relations.tree(c.id).rows;
    assert.deepEqual(rows.map(row=>row.title),['C','P','X']);
    relations.restoreMemoryEdges(result.before,result.after);
    assert.deepEqual(memory(),['P->X','X->C']);
  } finally{db.close();}
});

test('仅移除当前关联：子级不提升，全部变成没有记忆父级',()=>{
  const library=join(mkdtempSync(join(os.tmpdir(),'memory-remove-current-')),'library');
  const db=new Repository(library);
  try{
    const folder=db.create({kind:'folder',parentId:null,title:'F'}).node;
    const mk=title=>db.create({kind:'topic',parentId:folder.id,title}).node;
    const a=mk('A'),b=mk('B'),c=mk('C');
    const relations=new CardRelations(db);
    relations.addMemoryChild(a.id,b.id);
    relations.addMemoryChild(a.id,c.id);
    const undo=relations.removeCurrent(a.id);
    assert.equal(undo.removed.length,2);
    assert.deepEqual(undo.promoted,[]);
    // 子级没有记忆父级了，也没有被提升到 A 的爷级
    const parentsOf=id=>db.query("SELECT parent_id FROM card_relations WHERE child_id=? AND kind='memory'").all(id);
    assert.deepEqual(parentsOf(b.id),[]);
    assert.deepEqual(parentsOf(c.id),[]);
    relations.restore(undo.removed,undo.promoted);
    assert.equal(db.query("SELECT count(*) c FROM card_relations WHERE kind='memory'").get().c,2);
  } finally{db.close();}
});

test('schema 34 keeps historical undirected links and direct edges after migration',()=>{
  const {mkdtempSync,rmSync}=require('node:fs');
  const {join}=require('node:path');
  const root=mkdtempSync(join(require('node:os').tmpdir(),'memory-schema-34-'));
  let db=new Repository(root);
  try{
    const folder=db.create({kind:'folder',title:'Fixture'}).node;
    const a=db.create({kind:'topic',parentId:folder.id,title:'A'}).node;
    const b=db.create({kind:'topic',parentId:folder.id,title:'B'}).node;
    const relations=new CardRelations(db);
    relations.addMemoryChild(a.id,b.id);
    relations.addRelated(a.id,b.id);
    db.db.exec('ALTER TABLE card_relations DROP COLUMN related_role; PRAGMA user_version=34');
    db.close();
    db=new Repository(root);
    assert.equal(db.info().schemaVersion,42);
    const migrated=new CardRelations(db);
    for(const [id,target,directRole] of [[a.id,b.id,'child'],[b.id,a.id,'parent']]){
      const related=migrated.tree(id,'related').rows.find(row=>row.id===target);
      assert.equal(related.role,'related');
      assert.equal(related.relatedRole,undefined);
      assert.equal(migrated.tree(id).rows.find(row=>row.id===target).role,directRole);
      assert.equal(migrated.tree(id,'memory').rows.find(row=>row.id===target),undefined);
    }
    assert.equal(migrated.addRelated(b.id,a.id,'sibling'),true);
    assert.equal(migrated.tree(a.id,'related').rows.find(row=>row.id===b.id).relatedRole,'sibling');
  }finally{db.close();rmSync(root,{recursive:true,force:true});}
});
