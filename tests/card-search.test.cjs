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
    const now = Date.UTC(2026, 11, 12, 12);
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

test('03-03 检索双路径（短词 LIKE 与 ≥3 字 FTS）与朴素对照语义一致、保留索引计划且移卡后分页准确', t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = library();
  const db = new Repository(dir);
  t.after(() => {
    db.close();
    fs.rmSync(path.dirname(dir), { recursive: true, force: true, maxRetries: 3 });
  });
  const f1 = db.create({ kind: 'folder', title: '一区' }).node.id;
  const f2 = db.create({ kind: 'folder', title: '二区' }).node.id;
  const fixtures = [
    { title: '100% 浓度', content: '计算 a_b 与 x\\y 的比值', answer: 'say "hi" here', tags: ['公式_1', '折扣100%'] },
    { title: '1000 浓度', content: '计算 axb 与 x/y 的比值', answer: 'say hi here', tags: ['公式X1', '折扣1000'] },
    { title: '热力学', content: '饱和蒸气压和凝结过程', answer: '日本語の飽和蒸気圧', tags: ['物理化学', '短标'] },
    { title: '引号测试', content: '包含"双引号"与prop:ivl>=abc"def片段', answer: '无', tags: ['quote"tag'] },
    { title: '符号边界', content: 'foo%bar 和 foo_bar 和 foo\\bar', answer: '---', tags: ['a%b', 'a_b'] },
    { title: 'ASCII大小写', content: 'AlphaBeta Gamma', answer: 'DeltaEpsilon', tags: ['TagCase'] },
    { title: '排除对照', content: '咖啡与茶', answer: '拿铁咖啡', tags: ['饮品'] },
    { title: '跨列边界', content: '前缀AB', answer: 'CD后缀', tags: ['XY'] },
    { title: '表情测试', content: '火箭🚀发射🚀基地', answer: '🚀A🚀', tags: ['🚀tag'] },
  ];
  const cards = fixtures.map((f, i) => {
    const node = db.create({
      kind: 'cloze',
      parentId: i % 2 === 0 ? f1 : f2,
      title: f.title,
      content: f.content,
      answer: f.answer,
    }).node;
    for (const tg of f.tags) tag(db, node.id, tg);
    return { ...node, tags: f.tags };
  });
  const catalog = new CardCatalog(db);
  const ci = s => s.replace(/[A-Z]/g, c => c.toLowerCase());
  const match = (card, term) =>
    [card.title, card.content, card.answer, card.id, ...card.tags].some(s => ci(s).includes(ci(term)));

  const cases = [
    ['凝结', [['凝结', false]]],
    ['饱和蒸', [['饱和蒸', false]]],
    ['饱和蒸气压', [['饱和蒸气压', false]]],
    ['100%', [['100%', false]]],
    ['0%', [['0%', false]]],
    ['a_b', [['a_b', false]]],
    ['_b', [['_b', false]]],
    ['x\\y', [['x\\y', false]]],
    ['\\y', [['\\y', false]]],
    ['foo%bar', [['foo%bar', false]]],
    ['foo_bar', [['foo_bar', false]]],
    ['foo\\bar', [['foo\\bar', false]]],
    ['alphabeta', [['alphabeta', false]]],
    ['物理化学', [['物理化学', false]]],
    ['短标', [['短标', false]]],
    ['-咖啡', [['咖啡', true]]],
    ['-饱和蒸', [['饱和蒸', true]]],
    ['咖啡 -拿铁', [['咖啡', false], ['拿铁', true]]],
    ['火箭🚀', [['火箭🚀', false]]],
    ['🚀发', [['🚀发', false]]],
    ['🚀A🚀', [['🚀A🚀', false]]],
    ['ABCD', [['ABCD', false]]],
    ['tagcase', [['tagcase', false]]],
    ['折扣100%', [['折扣100%', false]]],
    ['公式_1', [['公式_1', false]]],
    ['"100% 浓度"', [['100% 浓度', false]]],
    ['"a_b 与"', [['a_b 与', false]]],
    ['prop:ivl>=abc"def', [['prop:ivl>=abc"def', false]]],
  ];

  for (const [query, spec] of cases) {
    const expected = cards
      .filter(card => spec.every(([term, neg]) => (neg ? !match(card, term) : match(card, term))))
      .map(card => card.id)
      .sort();
    const listIds = catalog.list({ query, limit: 100 }).items.map(r => r.id).sort();
    const treeIds = catalog.tree({ query }).flatMap(b => b.items.map(r => r.id)).sort();
    assert.deepEqual(listIds, expected, `list mismatch for ${query}`);
    assert.deepEqual(treeIds, expected, `tree mismatch for ${query}`);
  }

  // 否定组 + OR：长短词混合与列表/树一致
  const mixedList = catalog.list({ query: '物理化学 -凝结 OR 浓度 -1000', limit: 100 }).items.map(r => r.id).sort();
  const mixedTree = catalog.tree({ query: '物理化学 -凝结 OR 浓度 -1000' }).flatMap(b => b.items.map(r => r.id)).sort();
  assert.deepEqual(mixedList, [cards[0].id]);
  assert.deepEqual(mixedTree, [cards[0].id]);

  // 移动卡片后按游标分页：结果与单页全量顺序完全一致
  db.move(cards[0].id, f2, null, false);
  const p1 = catalog.list({ folderId: f2, query: '浓度', sort: 'created', direction: 'asc', limit: 1 });
  const p2 = catalog.list({
    folderId: f2,
    query: '浓度',
    sort: 'created',
    direction: 'asc',
    limit: 1,
    cursor: p1.nextCursor,
    countTotal: false,
  });
  const full = catalog.list({ folderId: f2, query: '浓度', sort: 'created', direction: 'asc', limit: 50 });
  assert.deepEqual([...p1.items, ...p2.items].map(r => r.id), full.items.map(r => r.id));

  // 查询计划守卫：≥3 字必须命中 FTS 虚拟表索引与 INTEGER PRIMARY KEY，禁止退化为全表 LIKE
  const planLong = db
    .query(
      "EXPLAIN QUERY PLAN SELECT n.id FROM nodes n WHERE n.deleted_at IS NULL AND n.kind!='folder' AND n.rowid IN(SELECT rowid FROM nodes_substrings WHERE nodes_substrings MATCH '\"饱和蒸\"' UNION SELECT tn.rowid FROM node_tags t JOIN nodes tn ON tn.id=t.node_id WHERE t.tag LIKE '%饱和蒸%' ESCAPE '\\')",
    )
    .all()
    .map(r => r.detail)
    .join('\n');
  assert.match(planLong, /nodes_substrings VIRTUAL TABLE/);
  assert.match(planLong, /INTEGER PRIMARY KEY/);
});

test('prop:due 用相对天数比较待办与复习，排除留存和暂停检测卡', async t => {
  const {openLibraryV48}=require('../dist/storage-test.cjs');
  const now=Date.UTC(2026,6,15,10);
  const {repository:db}=await openLibraryV48(library());
  t.after(()=>db.close());
  const study=await StudyService.create(db,()=>now);
  const catalog=new CardCatalog(db,()=>now,()=>study.config().settings);
  const parentId=db.ensureDefaultFolder();
  const make=(kind,title)=>{
    const {node}=db.create({kind,parentId,title});
    study.register(node.id);
    return node.id;
  };
  const todo=make('topic','todo'), review=make('cloze','review'), held=make('topic','held');
  make('cloze','not enrolled');
  study.setEnabled(review,true);
  study.setHold(held,true);
  db.query('UPDATE reading_state SET due_at=? WHERE node_id=?').run(now-86400000,todo);
  db.query('UPDATE review_cards SET due_at=? WHERE node_id=?').run(now+5*86400000,review);
  const find=query=>catalog.list({scope:'all',query}).items.map(c=>c.id).sort();
  assert.deepEqual(find('prop:due<=4'),[todo]);
  assert.deepEqual(find('prop:due<=5'),[todo,review].sort());
  assert.deepEqual(find('@J prop:due>=5'),[review]);
});

function utcTime(year, month, day, hour = 0, minute = 0) {
  return Date.UTC(year, month - 1, day, hour, minute);
}

function sortedIds(ids) {
  return [...ids].sort();
}

function useTimeZone(t, zone) {
  const previous = process.env.TZ;
  process.env.TZ = zone;
  t.after(() => {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  });
}

async function dueFixture(nowRef) {
  const { openLibraryV48 } = require('../dist/storage-test.cjs');
  const { repository: db } = await openLibraryV48(library());
  const study = await StudyService.create(db, () => nowRef.now);
  const catalog = new CardCatalog(db, () => nowRef.now);
  const parentId = db.ensureDefaultFolder();
  const add = (kind, title) => {
    const { node } = db.create({ kind, parentId, title });
    study.register(node.id);
    if (kind === 'cloze') study.setEnabled(node.id, true);
    return node.id;
  };
  const setDue = (kind, id, dueAt) => {
    const table = kind === 'cloze' ? 'review_cards' : 'reading_state';
    db.query(`UPDATE ${table} SET due_at=? WHERE node_id=?`).run(dueAt, id);
  };
  const find = query => catalog.list({ scope: 'all', query, limit: 1000 }).items.map(row => row.id).sort();
  return { db, study, catalog, add, setDue, find };
}

test('prop:due 同一学习日相隔超过 12 小时仍为 0', async t => {
  useTimeZone(t, 'Asia/Shanghai');
  const nowRef = { now: utcTime(2026, 5, 15, 4, 5) };
  const { db, add, setDue, find } = await dueFixture(nowRef);
  t.after(() => db.close());
  const dueAt = utcTime(2026, 5, 16, 3, 55);
  const todo = add('topic', '待办同学习日');
  const review = add('cloze', '复习同学习日');
  setDue('topic', todo, dueAt);
  setDue('cloze', review, dueAt);
  const both = sortedIds([todo, review]);
  assert.equal(dueAt - nowRef.now, (23 * 60 + 50) * 60 * 1000);
  assert.deepEqual(find('prop:due=0'), both);
  assert.deepEqual(find('prop:due<=0'), both);
  assert.deepEqual(find('prop:due>=0'), both);
  assert.deepEqual(find('prop:due=1'), []);
  assert.deepEqual(find('prop:due>0'), []);
});

test('prop:due 在 04:00 日切点前后一分钟按学习日归属', async t => {
  useTimeZone(t, 'Asia/Shanghai');
  const nowRef = { now: utcTime(2026, 5, 15, 3, 59) };
  const { db, add, setDue, find } = await dueFixture(nowRef);
  t.after(() => db.close());
  const todoAtCut = add('topic', '切点待办');
  const reviewAtCut = add('cloze', '切点复习');
  const todoBefore = add('topic', '切前待办');
  const reviewBefore = add('cloze', '切前复习');
  setDue('topic', todoAtCut, utcTime(2026, 5, 15, 4, 0));
  setDue('cloze', reviewAtCut, utcTime(2026, 5, 15, 4, 0));
  setDue('topic', todoBefore, utcTime(2026, 5, 15, 3, 59));
  setDue('cloze', reviewBefore, utcTime(2026, 5, 15, 3, 59));
  const atCut = sortedIds([todoAtCut, reviewAtCut]);
  const beforeCut = sortedIds([todoBefore, reviewBefore]);
  // 03:59 查询：当天 04:00 到期属于下一学习日，命中 1 不命中 0
  assert.deepEqual(find('prop:due=1'), atCut);
  assert.ok(!find('prop:due=0').includes(todoAtCut));
  assert.ok(!find('prop:due=0').includes(reviewAtCut));
  assert.deepEqual(find('prop:due=0'), beforeCut);
  // 04:00 再查：当天 04:00 到期命中 0，当天 03:59 到期命中 -1
  nowRef.now = utcTime(2026, 5, 15, 4, 0);
  assert.deepEqual(find('prop:due=0'), atCut);
  assert.deepEqual(find('prop:due=-1'), beforeCut);
  assert.deepEqual(find('prop:due=1'), []);
});

test('prop:due 正负偏移与全部比较符按学习日差匹配', async t => {
  useTimeZone(t, 'Asia/Shanghai');
  const nowRef = { now: utcTime(2026, 5, 15, 10, 0) };
  const { db, add, setDue, find } = await dueFixture(nowRef);
  t.after(() => db.close());
  const groups = new Map();
  for (const offset of [-2, -1, 0, 1, 2]) {
    const ids = [];
    for (const kind of ['topic', 'cloze']) {
      const id = add(kind, `偏移 ${offset} ${kind}`);
      setDue(kind, id, utcTime(2026, 5, 15 + offset, 10, 0));
      ids.push(id);
    }
    groups.set(offset, ids.sort());
  }
  const pick = (...offsets) => offsets.flatMap(offset => groups.get(offset)).sort();
  assert.deepEqual(find('prop:due=-2'), pick(-2));
  assert.deepEqual(find('prop:due=-1'), pick(-1));
  assert.deepEqual(find('prop:due=0'), pick(0));
  assert.deepEqual(find('prop:due=1'), pick(1));
  assert.deepEqual(find('prop:due=2'), pick(2));
  assert.deepEqual(find('prop:due!=0'), pick(-2, -1, 1, 2));
  assert.deepEqual(find('prop:due<0'), pick(-2, -1));
  assert.deepEqual(find('prop:due<=0'), pick(-2, -1, 0));
  assert.deepEqual(find('prop:due>0'), pick(1, 2));
  assert.deepEqual(find('prop:due>=0'), pick(0, 1, 2));
  assert.deepEqual(find('prop:due<1'), pick(-2, -1, 0));
  assert.deepEqual(find('prop:due<=1'), pick(-2, -1, 0, 1));
  assert.deepEqual(find('prop:due>-1'), pick(0, 1, 2));
  assert.deepEqual(find('prop:due>=1'), pick(1, 2));
  assert.deepEqual(find('-prop:due=0'), pick(-2, -1, 1, 2));
});

test('prop:due 与 rated 按学习日切点，added 与 edited 按实际日切点', async t => {
  useTimeZone(t, 'Asia/Shanghai');
  const nowRef = { now: utcTime(2026, 5, 15, 3, 0) };
  const { db, study, add, setDue, find } = await dueFixture(nowRef);
  t.after(() => db.close());
  const todoA = add('topic', '学习日当天');
  const todoB = add('topic', '学习日次日');
  setDue('topic', todoA, utcTime(2026, 5, 15, 5, 59));
  setDue('topic', todoB, utcTime(2026, 5, 15, 6, 0));
  db.setSetting('studySettings', { ...study.config().settings, dayStartHour: 6, actualDayStartHour: 2 });
  assert.deepEqual(find('prop:due=0'), [todoA]);
  assert.deepEqual(find('prop:due=1'), [todoB]);
  const log = (id, at) =>
    db
      .query(
        "INSERT INTO review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details) VALUES(?,?,?,3,'ts-fsrs/6.0.0:FSRS-6','{}','{}','{}')",
      )
      .run(`log-${id}`, id, at);
  log(todoA, utcTime(2026, 5, 14, 6, 0));
  log(todoB, utcTime(2026, 5, 14, 5, 59));
  assert.deepEqual(find('rated:1'), [todoA]);
  const old = new Date(2026, 0, 1).toISOString();
  db.query('UPDATE nodes SET created_at=?, updated_at=?').run(old, old);
  const stampA = new Date(utcTime(2026, 5, 15, 1, 59)).toISOString();
  const stampB = new Date(utcTime(2026, 5, 15, 2, 0)).toISOString();
  db.query('UPDATE nodes SET created_at=?, updated_at=? WHERE id=?').run(stampA, stampA, todoA);
  db.query('UPDATE nodes SET created_at=?, updated_at=? WHERE id=?').run(stampB, stampB, todoB);
  assert.deepEqual(find('added:1'), [todoB]);
  assert.deepEqual(find('edited:1'), [todoB]);
});

test('prop:due 跨夏令时 仍按 UTC 学习日计算', async t => {
  useTimeZone(t, 'America/New_York');
  const nowRef = { now: utcTime(2026, 3, 7, 4, 0) };
  const { db, add, setDue, find } = await dueFixture(nowRef);
  t.after(() => db.close());
  const todo = add('topic', '春季待办');
  const review = add('cloze', '春季复习');
  const springDue = utcTime(2026, 3, 8, 4, 0);
  assert.equal(springDue - nowRef.now, 24 * 3600000);
  setDue('topic', todo, springDue);
  setDue('cloze', review, springDue);
  const both = sortedIds([todo, review]);
  assert.deepEqual(find('prop:due=1'), both);
  assert.deepEqual(find('prop:due=0'), []);
  const fallNow = utcTime(2026, 10, 31, 4, 0);
  const fallDue = utcTime(2026, 11, 1, 3, 59);
  assert.equal(fallDue - fallNow, (23 * 60 + 59) * 60 * 1000);
  nowRef.now = fallNow;
  setDue('topic', todo, fallDue);
  setDue('cloze', review, fallDue);
  assert.deepEqual(find('prop:due=0'), both);
  assert.deepEqual(find('prop:due=1'), []);
});
