const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,mkdirSync}=require('node:fs'),os=require('node:os');
const {join,resolve}=require('node:path');
const {Repository,StudyService,CardCatalog,DEFAULT_SETTINGS}=require('../dist/storage-test.cjs');
// 单测断言的是精确到期时间，这里关掉学习步抖动
DEFAULT_SETTINGS.learningStepFuzz=false;DEFAULT_SETTINGS.reviewFuzz=false;

function repo(){return new Repository(mkdtempSync(join(os.tmpdir(),'catalog-')));}
function create(db,service,parentId,kind='cloze',title='题目',content='问题',answer='答案'){
 const node=db.create({parentId,kind,title}).node;db.save({id:node.id,revision:0,content,answer:kind==='cloze'?answer:''});service.register(node.id);if(kind==='cloze')service.setEnabled(node.id,true);return node;
}
test('冲突筛选包含已移入垃圾桶的卡片和目录',()=>{
 const db=repo();
 try{
  const folder=db.create({kind:'folder',title:'资料'}).node;
  const card=db.create({kind:'topic',parentId:folder.id,title:'冲突卡片'}).node;
  db.remove(card.id);
  const catalog=new CardCatalog(db);
  assert.deepEqual(catalog.list().items,[]);
  const matches=catalog.list({status:'conflict',conflictIds:[card.id,folder.id,'无效']});
  assert.equal(matches.total,2);
  assert.ok(matches.items.find(row=>row.id===card.id).deletedAt);
  assert.equal(matches.items.find(row=>row.id===folder.id).kind,'folder');
  assert.ok(catalog.tree({statuses:['conflict'],conflictIds:[card.id,folder.id]}).some(branch=>branch.items.some(row=>row.id===folder.id)));
 }finally{db.close();}
});
test('catalog pages all types without bodies, keeps stable duplicate titles and searches Chinese fragments literally',async()=>{
 const db=repo();try{
  const folder={id:'f',kind:'folder',parentId:null,sourceId:null,title:'资料',content:'',answer:'',anchor:null,position:0};
  const cards=Array.from({length:205},(_,i)=>({id:'c'+String(i).padStart(4,'0'),kind:i%2?'cloze':'material',parentId:'f',sourceId:null,
   title:'重复名',content:i===42?'正文里才有渐进阅读这个词':'正文'.repeat(20),answer:i===43?'答案中有记忆曲线':'答案',anchor:null,position:i+1}));
  db.importData([folder,...cards],'catalog-test');await StudyService.create(db);
  const catalog=new CardCatalog(db),first=catalog.list({sort:'title',direction:'asc'}),second=catalog.list({sort:'title',direction:'asc',offset:100});
  assert.equal(first.total,205);assert.equal(first.items.length,100);assert.equal(second.items.length,100);
  assert.equal(new Set([...first.items,...second.items].map(n=>n.id)).size,200);
  assert.equal(catalog.list({offset:200}).items.length,5);
  for(const row of first.items){assert.equal(row.content,undefined);assert.equal(row.answer,undefined);assert.equal(row.folderTitle,'资料');}
  assert.deepEqual(catalog.list({query:'渐进阅读'}).items.map(n=>n.id),['c0042']);
  assert.deepEqual(catalog.list({query:'记忆曲线'}).items.map(n=>n.id),['c0043']);
  assert.deepEqual(catalog.list({query:'c0041'}).items.map(n=>n.id),['c0041']);
  assert.equal(catalog.list({query:"' OR 1=1 --"}).total,0);
  assert.equal(catalog.list({query:'%'}).total,0);assert.equal(catalog.list({query:'_'}).total,0);
  db.remove('c0042');assert.equal(catalog.list({query:'渐进阅读'}).total,0);
  const node=db.getNode('c0043');db.save({id:node.id,revision:node.revision,content:node.content,answer:'新的中文检索值'});
  assert.equal(catalog.list({query:'记忆曲线'}).total,0);assert.equal(catalog.list({query:'中文检索值'}).total,1);
  db.rename(node.id,'新的中文显示名');assert.equal(catalog.list({query:'中文显示名'}).total,1);
 }finally{db.close();}
});
test('catalog tree lists visible parent branches before standalone cards at every level',()=>{
 const db=repo();try{
  const folder=db.create({kind:'folder',title:'Fixture'}).node;
  const make=(title,parentId=folder.id)=>db.create({kind:'topic',parentId,title}).node;
  const standalone=make('排序 单卡一');
  const parent=make('排序 父卡一');
  const anotherStandalone=make('排序 单卡二');
  const anotherParent=make('排序 父卡二');
  const leaf=make('排序 普通子卡',parent.id);
  const nested=make('排序 带子卡的分支',parent.id);
  const grandchild=make('排序 孙卡',nested.id);
  const secondChild=make('另一组子卡',anotherParent.id);
  const catalog=new CardCatalog(db);
  const tree=(input={})=>new Map(catalog.tree({...input,folderId:folder.id})
    .map(branch=>[branch.parentId,branch.items.map(card=>card.id)]));
  const branches=tree();
  assert.deepEqual(branches.get(null),[parent.id,anotherParent.id,standalone.id,anotherStandalone.id]);
  assert.deepEqual(branches.get(parent.id),[nested.id,leaf.id]);
  assert.deepEqual(branches.get(nested.id),[grandchild.id]);
  assert.deepEqual(branches.get(anotherParent.id),[secondChild.id]);
  assert.deepEqual(tree({query:'排序'}).get(null),[parent.id,standalone.id,anotherStandalone.id,anotherParent.id]);
 }finally{db.close();}
});
test('catalog filters reflect actual FSRS and reading states, empty cards, suspension and folder ownership',async()=>{
 const db=repo();let now=Date.now()+60000;try{
  const service=await StudyService.create(db,()=>now),catalog=new CardCatalog(db,()=>now);const config=service.config();await service.saveConfig({settings:{...config.settings,enableShortTerm:true},shortcuts:config.shortcuts});
  const f=db.create({kind:'folder',title:'A'}).node,g=db.create({kind:'folder',title:'B'}).node;
  const review=create(db,service,f.id);let snapshot=service.start(f.id,'cards');
  service.grade({sessionId:snapshot.sessionId,token:snapshot.item.token,revision:snapshot.item.revision,rating:4});
  const learning=create(db,service,f.id);snapshot=service.start(f.id,'cards');
  service.grade({sessionId:snapshot.sessionId,token:snapshot.item.token,revision:snapshot.item.revision,rating:3});
  const material=create(db,service,f.id,'material'),empty=db.create({kind:'cloze',parentId:f.id}).node;service.register(empty.id);
  const other=create(db,service,g.id);assert.equal(catalog.list({folderId:f.id}).total,4);
  assert.deepEqual(catalog.list({folderId:f.id,status:'learning'}).items.map(n=>n.id),[learning.id]);
  assert.deepEqual(catalog.list({folderId:f.id,status:'review'}).items.map(n=>n.id),[review.id]);
  assert.deepEqual(catalog.list({folderId:f.id,status:'empty'}).items.map(n=>n.id),[]);
  assert.deepEqual(catalog.list({folderId:f.id,status:'push'}).items.map(n=>n.id),[empty.id,material.id]);
  assert.equal(catalog.list({kind:'cloze'}).total,4);assert.equal(catalog.list({kind:'material'}).total,1);
  // 1.191：多选筛选——组内 OR、组间 AND；空数组 = 不筛选。
  const all= catalog.list({folderId:f.id}).total;
  assert.equal(catalog.list({folderId:f.id,kinds:[]}).total,all);
  assert.equal(catalog.list({folderId:f.id,statuses:[]}).total,all);
  assert.equal(catalog.list({folderId:f.id,kinds:['material']}).total,1);
  assert.equal(catalog.list({folderId:f.id,kinds:['material','cloze']}).total,4);
  assert.deepEqual(catalog.list({folderId:f.id,kinds:['cloze'],statuses:['review','learning']}).items.map(n=>n.id).sort(),
    [learning.id,review.id].sort());
  assert.equal(catalog.list({folderId:f.id,kinds:['material'],statuses:['review','learning']}).total,0);
  service.setEnabled(learning.id,false);assert.ok(catalog.list({status:'suspended'}).items.some(n=>n.id===learning.id));
  assert.equal(catalog.list({folderId:g.id}).items[0].id,other.id);
  service.setEnabled(learning.id,true);now+=600000;
  assert.ok(catalog.list({folderId:f.id,status:'due'}).items.some(n=>n.id===learning.id));
 }finally{db.close();}
});
test('catalog rejects unsafe sort/filter values and bounds the page size',()=>{
 const db=repo();try{
  const catalog=new CardCatalog(db);
  assert.throws(()=>catalog.list({sort:'title;DROP TABLE nodes'}),/排序/);
  assert.throws(()=>catalog.list({status:'unknown'}),/筛选/);
  assert.throws(()=>catalog.list({query:'x'.repeat(201)}),/200/);
  assert.throws(()=>catalog.list({offset:Infinity}),/页码/);
  assert.equal(catalog.list({limit:10000}).limit,10000);
 }finally{db.close();}
});
test('Anki 搜索：rated / added / edited 与 prop:ivl / prop:lapses 走真实字段',async()=>{
 const db=repo(),now=Date.now()+60000;
 try{
  const service=await StudyService.create(db,()=>now),catalog=new CardCatalog(db,()=>now);
  // 学习提前限制会让刚评过的学习卡立刻回到队列，这里关掉，按「一次一张」驱动
  const config=service.config();
  await service.saveConfig({settings:{...config.settings,learnAheadMinutes:0},shortcuts:config.shortcuts});
  const folder=db.create({kind:'folder',title:'牌组'}).node;
  const easy=create(db,service,folder.id,'cloze','简单卡');
  const again=create(db,service,folder.id,'cloze','重来卡');
  const material=create(db,service,folder.id,'material','没复习的主题');
  // 「重来卡」先做成复习卡，评「重来」才会累计 lapses（新卡答重来不算遗忘）
  {
   const row=db.query('SELECT state FROM review_cards WHERE node_id=?').get(again.id);
   const state={...JSON.parse(row.state),state:2,stability:10,stabilityFast:10,difficulty:5,reps:1,lastReviewAt:new Date(now-10*86400000),dueAt:new Date(now)};
   db.query('UPDATE review_cards SET stage=2,due_at=?,state=? WHERE node_id=?').run(now,JSON.stringify(state),again.id);
   service.invalidate();
  }
  let snapshot=service.start(folder.id,'cards');
  while(snapshot.item){
   const rating=snapshot.item.id===easy.id?4:snapshot.item.id===again.id?1:3;
   snapshot=service.grade({sessionId:snapshot.sessionId,token:snapshot.item.token,revision:snapshot.item.revision,rating});
  }
  const ids=(input)=>catalog.list(input).items.map(row=>row.id).sort();
  assert.deepEqual(ids({query:'rated:1'}),[easy.id,again.id].sort(),'今天答过的两张');
  assert.deepEqual(ids({query:'rated:1:1'}),[again.id],'只看评过「重来」的');
  assert.deepEqual(ids({query:'rated:1:4'}),[easy.id],'只看评过「简单」的');
  assert.deepEqual(ids({query:'-rated:1'}),[material.id],'没答过的只剩主题');
  assert.equal(ids({query:'added:1'}).length,3,'三张都是今天新建的');
  assert.equal(ids({query:'edited:1'}).length,3,'三张都是今天保存过的');
  assert.equal(ids({query:'added:1 rated:1'}).length,2,'相邻条件是 AND');
  assert.deepEqual(ids({query:'prop:ivl>=1'}),[easy.id],'ivl 读 scheduledDays');
  assert.equal(ids({query:'prop:ivl>=1000'}).length,0);
  assert.deepEqual(ids({query:'prop:lapses>=1'}),[again.id],'lapses 读 state 里的真实次数');
  assert.equal(ids({query:'prop:lapses>=5'}).length,0);
 }finally{db.close();}
});

test('catalog sorts stay consistent page by page and default browsing skips reading state',async()=>{
 const db=repo();try{
  const f1=db.create({kind:'folder',title:'甲组'}).node,f2=db.create({kind:'folder',title:'乙组'}).node;
  const service=await StudyService.create(db);
  const kinds=['topic','material','cloze','cloze','material','topic','cloze','material','cloze','topic','cloze','material'];
  const cards=kinds.map((kind,i)=>create(db,service,i%3===0?f1.id:f2.id,kind,'标题'+String.fromCharCode(90-i),'内容'+i,'答案'));
  const catalog=new CardCatalog(db);
  assert.equal(catalog.list({limit:100}).total,cards.length);
  for(const sort of ['created','updated','title','due','kind','folder','state','reps']){
   for(const direction of ['asc','desc']){
    const full=catalog.list({sort,direction,limit:100}).items.map(row=>row.id);
    assert.equal(full.length,cards.length,`${sort} ${direction} 全量`);
    const paged=[];let offset=0;
    for(;;){
     const page=catalog.list({sort,direction,limit:3,offset});
     assert.equal(page.total,cards.length,`${sort} ${direction} total`);
     paged.push(...page.items.map(row=>row.id));
     if(page.items.length<3)break;
     offset+=3;
    }
    assert.deepEqual(paged,full,`${sort} ${direction} 分页顺序一致`);
   }
  }
  const beyond=catalog.list({offset:100});
  assert.deepEqual(beyond.items,[]);assert.equal(beyond.total,cards.length,'越界翻页仍返回精确总数');
  const sqls=[],original=db.query.bind(db);
  db.query=sql=>{sqls.push(sql);return original(sql);};
  try{catalog.list({sort:'created'});}finally{db.query=original;}
  const pageSql=sqls.find(sql=>sql.includes('SELECT n.id AS id'));
  assert.ok(pageSql,'首页先只取主键');
  const plan=db.query('EXPLAIN QUERY PLAN '+pageSql).all(3,0).map(row=>String(row.detail));
  assert.ok(!plan.some(detail=>detail.includes('reading_state')),'默认浏览首页不连接阅读状态表');
  assert.ok(plan.some(detail=>detail.includes('nodes')),'首页直接走 nodes 索引');
 }finally{db.close();}
});

test('catalog cursor paging matches offset paging for every index-friendly sort',async()=>{
 const db=repo();try{
  const folder=db.create({kind:'folder',title:'游标'}).node;
  const service=await StudyService.create(db);
  const kinds=['cloze','material','topic','cloze','cloze','material','cloze','topic','cloze','material'];
  const cards=[];
  for(let i=0;i<40;i++)cards.push(create(db,service,folder.id,kinds[i%kinds.length],'标题'+String.fromCharCode(90-(i%26))+i,'内容'+i,'答案'));
  db.query('UPDATE review_cards SET due_at=NULL WHERE node_id IN (SELECT node_id FROM review_cards ORDER BY node_id LIMIT 3)').run();
  db.query('UPDATE review_cards SET reps=? WHERE node_id=?').run(7,cards[3].id);
  const catalog=new CardCatalog(db);
  for(const sort of ['created','updated','due','reps']){
   for(const direction of ['asc','desc']){
    const full=catalog.list({sort,direction,limit:200}).items.map(row=>row.id);
    assert.equal(full.length,cards.length,`${sort} ${direction} 全量`);
    const paged=[];let cursor=null;
    for(;;){
     const page=catalog.list({sort,direction,limit:4,cursor});
     paged.push(...page.items.map(row=>row.id));
     assert.equal(page.total,cards.length,`${sort} ${direction} total`);
     if(!page.nextCursor)break;
     cursor=page.nextCursor;
     assert.ok(paged.length<=cards.length+4,'游标不重复不越界');
    }
    assert.deepEqual(paged,full,`${sort} ${direction} 游标分页与整体顺序一致`);
   }
  }
  const sqls=[],original=db.query.bind(db);
  db.query=sql=>{sqls.push(sql);return original(sql);};
  try{
   const first=catalog.list({sort:'created',direction:'desc',limit:5});
   catalog.list({sort:'created',direction:'desc',limit:5,cursor:first.nextCursor});
  }finally{db.query=original;}
  const seekSql=sqls.filter(sql=>sql.includes('AS sortValue')).at(-1);
  assert.ok(seekSql,'游标页应带排序键');
  assert.ok(!/OFFSET/.test(seekSql),'游标页不再使用 OFFSET');
  assert.ok(seekSql.includes('n.position) <'),'倒序续读用严格小于定位');
  const bad=catalog.list({sort:'created',direction:'desc',limit:5,cursor:{sortValue:null,id:5}});
  assert.equal(bad.items.length,5,'非法游标形状回退为从头读取');
  assert.deepEqual(bad.items.map(row=>row.id),catalog.list({sort:'created',direction:'desc',limit:5}).items.map(row=>row.id));
 }finally{db.close();}
});

test('历史检索跨夏令时按完整 UTC 学习日回溯，起点前一毫秒不计入',t=>{
 const old=process.env.TZ;
 process.env.TZ='America/New_York';
 t.after(()=>{if(old===undefined)delete process.env.TZ;else process.env.TZ=old});
 const db=repo();
 try{
  db.setSetting('studySettings',{dayStartHour:4,actualDayStartHour:6});
  const parentId=db.ensureDefaultFolder();
  const ids=['前','后'].map(title=>db.create({kind:'topic',parentId,title}).node.id);
  for(const [month,date] of [[2,8],[10,1]]){
   const now=Date.UTC(2026,month,date,8), cutoff=Date.UTC(2026,month,date-1,6);
   const catalog=new CardCatalog(db,()=>now);
   for(const [i,id] of ids.entries()){
    const stamp=new Date(cutoff+i-1).toISOString();
    db.query('UPDATE nodes SET created_at=?,updated_at=? WHERE id=?').run(stamp,stamp,id);
   }
   for(const query of ['added:2','edited:2'])assert.deepEqual(catalog.list({query}).items.map(row=>row.id),[ids[1]]);
  }
 }finally{db.close()}
});
