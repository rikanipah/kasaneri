const assert=require('node:assert/strict');
const {test}=require('node:test');
const {mkdtempSync}=require('node:fs'),os=require('node:os');
const {join}=require('node:path');
const {Repository,CardRelations,CardCatalog,parseCardSearch,StudyService}=require('../dist/storage-test.cjs');

function library(){return join(mkdtempSync(join(os.tmpdir(),'card-search-')),'library');}
function tag(db,id,value){db.query('INSERT INTO node_tags VALUES (?,?)').run(id,value);}

test('前缀解析：@Z 主题 / @J 检测 / @T 提取 / @B 标签，大小写通用',()=>{
  assert.deepEqual(parseCardSearch('@J 质量分数'),{kinds:['cloze'],tag:null,text:'质量分数'});
  assert.deepEqual(parseCardSearch('  @z主题 '),{kinds:['topic'],tag:null,text:'主题'});
  assert.deepEqual(parseCardSearch('@T'),{kinds:['material'],tag:null,text:''});
  assert.deepEqual(parseCardSearch('@J@T 混合'),{kinds:['cloze','material'],tag:null,text:'混合'});
  // 后面紧跟英文字母时不算前缀，避免把 @Jane 这类标题吃掉
  assert.deepEqual(parseCardSearch('@Jane 名字'),{kinds:null,tag:null,text:'@Jane 名字'});
  // 只认开头，中间出现的 @ 仍按普通文字搜
  assert.deepEqual(parseCardSearch('质量 @J'),{kinds:null,tag:null,text:'质量 @J'});
  assert.deepEqual(parseCardSearch(''),{kinds:null,tag:null,text:''});
  // @B 吃紧跟其后的一个词当标签名，剩下的才是关键词；不写标签名表示「有标签即可」
  assert.deepEqual(parseCardSearch('@B leech 质量'),{kinds:null,tag:'leech',text:'质量'});
  assert.deepEqual(parseCardSearch('@B'),{kinds:null,tag:'',text:''});
  assert.deepEqual(parseCardSearch('@J @b leech'),{kinds:['cloze'],tag:'leech',text:''});
  // 中文标签名换回内部值
  assert.deepEqual(parseCardSearch('@B 留存判定 质量'),{kinds:null,tag:'hold',text:'质量'});
});

test('目录树与快速切换器搜索按类型前缀过滤',()=>{
  const db=new Repository(library());
  try{
    const folder=db.create({kind:'folder',title:'数学'}).node;
    const topic=db.create({kind:'topic',parentId:folder.id,title:'质量分数定义'}).node;
    const material=db.create({kind:'material',parentId:topic.id,title:'质量分数原文'}).node;
    const cloze=db.create({kind:'cloze',parentId:topic.id,title:'质量分数怎么算'}).node;
    const ids=rows=>rows.map(row=>row.id);
    assert.deepEqual(new Set(ids(db.search('质量分数'))),new Set([topic.id,material.id,cloze.id]));
    assert.deepEqual(ids(db.search('@Z 质量分数')),[topic.id]);
    assert.deepEqual(ids(db.search('@J 质量分数')),[cloze.id]);
    assert.deepEqual(ids(db.search('@T 质量分数')),[material.id]);
    assert.deepEqual(ids(db.search('@j 质量分数')),[cloze.id]);
    // 只写前缀时列出该类型，且不含文件夹
    const only=ids(db.search('@J'));
    assert.ok(only.includes(cloze.id));
    assert.ok(!only.includes(folder.id));
    assert.equal(db.search('').length,0);
    assert.equal(db.search('@X 质量分数').length,0);
  }finally{db.close();}
});

test('目录树与快速切换器搜索按标签前缀过滤',()=>{
  const db=new Repository(library());
  try{
    const folder=db.create({kind:'folder',title:'数学'}).node;
    const leechCloze=db.create({kind:'cloze',parentId:folder.id,title:'质量分数练习'}).node;
    const holdCloze=db.create({kind:'cloze',parentId:folder.id,title:'质量分数复习'}).node;
    const leechTopic=db.create({kind:'topic',parentId:folder.id,title:'质量分数定义'}).node;
    tag(db,leechCloze.id,'leech');tag(db,holdCloze.id,'hold');tag(db,leechTopic.id,'leech');
    const ids=rows=>rows.map(row=>row.id).sort();
    assert.deepEqual(ids(db.search('@B leech')),[leechCloze.id,leechTopic.id].sort());
    assert.deepEqual(ids(db.search('@B leech 练习')),[leechCloze.id]);
    assert.deepEqual(ids(db.search('@B 留存判定')),[holdCloze.id]);
    assert.deepEqual(ids(db.search('@B lee')),[leechCloze.id,leechTopic.id].sort());
    // 与类型前缀叠加
    assert.deepEqual(ids(db.search('@J @B leech')),[leechCloze.id]);
    // 只写 @B：列出所有带标签的卡片
    assert.deepEqual(ids(db.search('@B')),[leechCloze.id,holdCloze.id,leechTopic.id].sort());
  }finally{db.close();}
});

test('关联/先修选择器搜索按类型前缀过滤',()=>{
  const db=new Repository(library());
  try{
    const folder=db.create({kind:'folder',title:'数学'}).node;
    const host=db.create({kind:'cloze',parentId:folder.id,title:'宿主卡'}).node;
    const topic=db.create({kind:'topic',parentId:folder.id,title:'质量分数定义'}).node;
    const material=db.create({kind:'material',parentId:topic.id,title:'质量分数原文'}).node;
    const other=db.create({kind:'cloze',parentId:folder.id,title:'质量分数练习'}).node;
    const relations=new CardRelations(db);
    const ids=rows=>rows.map(row=>row.id).sort();
    assert.deepEqual(ids(relations.search(host.id,'质量')),[topic.id,material.id,other.id].sort());
    assert.deepEqual(ids(relations.search(host.id,'@Z 质量')),[topic.id]);
    assert.deepEqual(ids(relations.search(host.id,'@J 质量')),[other.id]);
    // 先修只列检测卡，前缀与它取交集
    assert.deepEqual(relations.search(host.id,'@Z 质量',true),[]);
    assert.ok(relations.search(host.id,'@Z').some(row=>row.id===topic.id));
    // 路径写法同样认前缀
    assert.deepEqual(ids(relations.search(host.id,'@T 数学/质量')),[material.id]);
    // 标签前缀
    tag(db,other.id,'leech');
    assert.deepEqual(ids(relations.search(host.id,'@B leech')),[other.id]);
    assert.deepEqual(ids(relations.search(host.id,'@B leech 质量')),[other.id]);
  }finally{db.close();}
});

test('浏览页搜索按类型与标签前缀过滤，并与筛选取交集',()=>{
  const db=new Repository(library());
  try{
    const folder=db.create({kind:'folder',title:'数学'}).node;
    const topic=db.create({kind:'topic',parentId:folder.id,title:'质量分数定义'}).node;
    const material=db.create({kind:'material',parentId:topic.id,title:'质量分数原文'}).node;
    const cloze=db.create({kind:'cloze',parentId:topic.id,title:'质量分数怎么算'}).node;
    tag(db,cloze.id,'leech');tag(db,material.id,'leech');
    const catalog=new CardCatalog(db);
    const ids=input=>catalog.list(input).items.map(row=>row.id);
    assert.deepEqual(ids({query:'@Z 质量分数'}),[topic.id]);
    assert.deepEqual(ids({query:'@J 质量分数'}),[cloze.id]);
    assert.deepEqual(ids({query:'@T 质量分数'}),[material.id]);
    assert.ok(catalog.list({query:'@Z'}).items.every(row=>row.kind==='topic'));
    assert.deepEqual(ids({query:'@J 质量分数',kinds:['topic']}),[]);
    // 标签前缀：可单独用，也可和类型前缀叠加
    assert.deepEqual(ids({query:'@B leech'}).sort(),[cloze.id,material.id].sort());
    assert.deepEqual(ids({query:'@J @B leech'}),[cloze.id]);
    assert.deepEqual(ids({query:'@B leech',kinds:['material']}),[material.id]);
  }finally{db.close();}
});

test('自由文本搜 ≥3 字标签不再漏检：FTS 与标签条件是 OR 不是 AND',()=>{
  const db=new Repository(library());
  try{
    const folder=db.create({kind:'folder',title:'医学'}).node;
    const long=db.create({kind:'material',parentId:folder.id,title:'循环系统概述'}).node;
    tag(db,long.id,'心血管系统');
    const short=db.create({kind:'material',parentId:folder.id,title:'重点摘录'}).node;
    tag(db,short.id,'重点');
    const catalog=new CardCatalog(db);
    const ids=query=>catalog.list({query}).items.map(row=>row.id);
    // 5 字标签只存在 node_tags 里，FTS 索引里没有它；以前 MATCH 与标签条件用 AND 连，恒为 0 条
    assert.deepEqual(ids('心血管系统'),[long.id]);
    assert.deepEqual(ids('重点'),[short.id]);
    // 正文命中仍走 FTS
    assert.deepEqual(ids('循环系统概述'),[long.id]);
  }finally{db.close();}
});

test('review:N 按 FSRS 复习次数筛选，不再静默返回全库',()=>{
  const db=new Repository(library());
  try{
    const folder=db.create({kind:'folder',title:'牌组'}).node;
    const create=(title,reps)=>{
      const node=db.create({kind:'cloze',parentId:folder.id,title,content:'问',answer:'答'}).node;
      db.query("INSERT INTO review_cards(node_id,algorithm,algorithm_version,state,due_at,enabled,revision,updated_at,stage) VALUES(?,'fsrs','ts-fsrs/6.0.0:FSRS-6',?,?,1,0,?,2)")
        .run(node.id,JSON.stringify({reps}),Date.now(),new Date().toISOString());
      return node.id;
    };
    const light=create('只复习两次',2),heavy=create('复习五次',5);
    const catalog=new CardCatalog(db);
    const ids=query=>catalog.list({query}).items.map(row=>row.id);
    assert.deepEqual(ids('review:>=3').sort(),[heavy].sort());
    assert.deepEqual(ids('review:<3').sort(),[light].sort());
    assert.deepEqual(ids('review:5').sort(),[light,heavy].sort(),'不带比较符按 <= 处理，与解析层一致');
  }finally{db.close();}
});

test('非法属性条件回退成全文搜索，不再返回全库',()=>{
  const db=new Repository(library());
  try{
    const folder=db.create({kind:'folder',title:'牌组'}).node;
    const card=db.create({kind:'material',parentId:folder.id,title:'间隔与难度'}).node;
    const catalog=new CardCatalog(db);
    assert.ok(catalog.list({query:''}).items.length>=1,'空查询应返回全部');
    // prop:ivl>=abc 解析失败：整串按字面全文搜，匹配不到就是 0 条，而不是把条件丢掉返回全库
    assert.deepEqual(catalog.list({query:'prop:ivl>=abc'}).items,[]);
    assert.deepEqual(catalog.list({query:'prop:ivl>=abc'}).items.length,0);
    assert.equal(catalog.list({query:''}).items.length,1,'全库仍只有 1 张，证明上面不是被别的条件过滤');
    assert.equal(card.id,db.query("SELECT id FROM nodes WHERE kind='material'").get().id);
  }finally{db.close();}
});

test('搜索 OR 分组：组内 AND、组间 OR，且不吞掉外层筛选',()=>{
  const db=new Repository(library());
  try{
    const japanese=db.create({kind:'folder',title:'日语'}).node;
    const math=db.create({kind:'folder',title:'数学'}).node;
    const kana=db.create({kind:'material',parentId:japanese.id,title:'假名'}).node;
    const kanji=db.create({kind:'material',parentId:japanese.id,title:'汉字'}).node;
    const func=db.create({kind:'material',parentId:math.id,title:'函数'}).node;
    tag(db,kana.id,'甲');tag(db,kanji.id,'乙');tag(db,func.id,'乙');
    const catalog=new CardCatalog(db);
    const ids=query=>catalog.list({query}).items.map(row=>row.id).sort();

    // 以前 where.ts 遇到 __OR__ 直接 continue，两个 tag 变成 AND，结果恒为 0 条
    assert.deepEqual(ids('tag:甲 OR tag:乙'),[kana.id,kanji.id,func.id].sort());
    // AND 优先于 OR：(deck:日语 AND tag:甲) OR tag:乙 —— 数学牌组的「函数」必须出现在结果里，
    // 如果按 deck AND (甲 OR 乙) 算就会漏掉它
    assert.deepEqual(ids('deck:日语 tag:甲 OR tag:乙'),[kana.id,kanji.id,func.id].sort());
    // 外层筛选（类型/文件夹）仍在组外，不被 OR 吞掉
    assert.deepEqual(ids('tag:甲 OR tag:乙'),[kana.id,kanji.id,func.id].sort());
    // 首尾与连续的 OR 不报 SQL 语法错，空组直接丢掉
    assert.deepEqual(ids('OR tag:甲'),[kana.id]);
    assert.deepEqual(ids('tag:甲 OR'),[kana.id]);
    assert.deepEqual(ids('tag:甲 OR OR tag:乙'),[kana.id,kanji.id,func.id].sort());
    // 只有 OR、没有任何实际条件时，等价于空查询（全部返回），不报 SQL 语法错
    assert.deepEqual(ids('OR OR'),[kana.id,kanji.id,func.id].sort());
  }finally{db.close();}
});

test('浏览搜索：长短普通排除词同时作用于正文和标签，树表结果相同', () => {
  const db = new Repository(library());
  try {
    const parentId = db.create({ kind: 'folder', title: '饮品' }).node.id;
    const add = (title, content) => db.create({ parentId, kind: 'topic', title, content }).node.id;
    const green = add('绿茶', '萃取步骤');
    const red = add('红茶', '咖啡豆');
    const black = add('黑茶', '焙火');
    const cocoa = add('可可', '可可粉');
    tag(db, black, '咖啡豆');
    const catalog = new CardCatalog(db);
    const check = (query, expected) => {
      const page = catalog.list({ query });
      const branches = catalog.tree({ query });
      assert.deepEqual(page.items.map(row => row.id).sort(), [...expected].sort(), query);
      assert.equal(page.total, expected.length, query);
      assert.deepEqual(branches.flatMap(branch => branch.items.map(row => row.id)).sort(), [...expected].sort(), query);
    };
    check('茶', [green, red, black]);
    check('茶 咖啡豆', [red, black]);
    check('茶 -咖啡豆', [green]);
    check('茶 -豆', [green]);
    check('-咖啡豆', [green, cocoa]);
    check('茶 -咖啡豆 OR 可可', [green, cocoa]);
  } finally {
    db.close();
  }
});

test('浏览搜索：正常评分后的未来卡不算搁置，搁置查询与状态按钮一致', async () => {
  const db = new Repository(library());
  try {
    const now = new Date(2026, 11, 12, 12).getTime();
    const study = await StudyService.create(db, () => now);
    const catalog = new CardCatalog(db, () => now);
    const parentId = db.create({ kind: 'folder', title: '搁置验证' }).node.id;
    const add = title => {
      const id = db.create({ parentId, kind: 'cloze', title, content: '问题 […]', answer: '答案' }).node.id;
      study.register(id);
      study.setEnabled(id, true);
      return id;
    };
    const rated = add('正常评分');
    const session = study.start(parentId, 'cards');
    assert.equal(session.item.id, rated);
    study.grade({ sessionId: session.sessionId, token: session.item.token, revision: session.item.revision, rating: 3 });
    study.stop('cards');
    const row = db.query('SELECT due_at, buried_until FROM review_cards WHERE node_id=?').get(rated);
    assert.ok(row.due_at > now);
    assert.equal(row.buried_until, 0);
    assert.equal(db.nodes.cardTags(rated).includes('buried'), false);
    const buried = add('主动搁置');
    study.bury(buried, 'cards');
    const ids = input => catalog.list(input).items.map(item => item.id).sort();
    assert.deepEqual(ids({ status: 'buried' }), [buried]);
    assert.deepEqual(ids({ query: 'is:buried' }), [buried]);
    assert.deepEqual(ids({ query: '-is:buried' }), [rated]);
    assert.deepEqual(catalog.tree({ query: 'is:buried' }).flatMap(group => group.items.map(item => item.id)), [buried]);
    study.unbury(buried);
    assert.deepEqual(ids({ status: 'buried' }), []);
    assert.deepEqual(ids({ query: 'is:buried' }), []);
  } finally {
    db.close();
  }
});

test('单词检索保留字面符号、标题优先、分词和前缀限制', t=>{
  const dir=library();
  const db=new Repository(dir);
  t.after(()=>{db.close();require('node:fs').rmSync(require('node:path').dirname(dir),{recursive:true,maxRetries:3})});
  const parentId=db.create({kind:'folder',title:'单词'}).node.id;
  const add=(title,content='')=>db.create({kind:'material',parentId,title,content}).node.id;
  const infix=add('z %_ab');
  const head=add('%_ab xyz');
  const exact=add('%_Ab');
  const body=add('xyz', '%_ab');
  add('xxab');
  const ids=q=>db.search(q).map(x=>x.id);
  assert.deepEqual(ids('@T %_ab'), [exact,head,infix,body]);
  assert.deepEqual(ids('%_ab xyz'), [head,body]);
  assert.deepEqual(ids('@J %_ab'), []);
});
