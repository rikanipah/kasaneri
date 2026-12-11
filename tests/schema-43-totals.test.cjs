const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync}=require('node:fs'),os=require('node:os');
const {join}=require('node:path');
const {Repository,CardCatalog,boundedCount,materializedCount}=require('../dist/storage-test.cjs');
const repo=()=>new Repository(mkdtempSync(join(os.tmpdir(),'totals-')));
const create=(db,kind,parentId=null,title=kind)=>db.create({kind,parentId,title}).node;
const stored=db=>{
 const rows=db.query('SELECT folder_id,kind,total FROM node_kind_totals WHERE total<>0').all();
 return rows.map(row=>`${row.folder_id}|${row.kind}|${Number(row.total)}`).sort();
};
const actual=db=>{
 const rows=db.query("SELECT COALESCE(folder_id,'') AS folder_id,kind,COUNT(*) AS total FROM nodes WHERE deleted_at IS NULL AND kind<>'folder' GROUP BY 1,2").all();
 return rows.map(row=>`${row.folder_id}|${row.kind}|${Number(row.total)}`).sort();
};

test('node_kind_totals 随增删改移与回收站同步，且与实测计数严格一致',()=>{
 const db=repo();try{
  const a=create(db,'folder',null,'A'),b=create(db,'folder',null,'B');
  const t1=create(db,'topic',a.id,'t1'),m1=create(db,'material',a.id,'m1'),c1=create(db,'cloze',a.id,'c1');
  create(db,'material',b.id,'m2');create(db,'cloze',b.id,'c2');
  assert.deepEqual(stored(db),actual(db));
  assert.deepEqual(stored(db),[
   `${a.id}|cloze|1`,`${a.id}|material|1`,`${a.id}|topic|1`,`${b.id}|cloze|1`,`${b.id}|material|1`,
  ].sort());

  db.move(m1.id,b.id);
  assert.deepEqual(stored(db),actual(db),'跨文件夹移动后汇总跟随');

  db.setNodeMetadata?.(m1.id,{});
  db.query("UPDATE nodes SET kind='cloze' WHERE id=?").run(t1.id);
  assert.deepEqual(stored(db),actual(db),'改卡种后汇总跟随');

  db.remove(c1.id);
  assert.deepEqual(stored(db),actual(db),'进垃圾桶后汇总减少');
  assert.equal(materializedCount(db,{kinds:[],folderId:a.id}),1,'A 只剩被改种为检测卡的 t1');

  db.trashRestore(c1.id);
  assert.deepEqual(stored(db),actual(db),'恢复后汇总回补');

  const solo=create(db,'material',b.id,'solo');
  for(const table of ['system_cards','creation_undo','sync_content_dirty','node_tags','node_assets'])
    db.query('DELETE FROM '+table+' WHERE node_id=?').run(solo.id);
  db.query('DELETE FROM nodes WHERE id=?').run(solo.id);
  assert.deepEqual(stored(db),actual(db),'硬删除后汇总减少');
  assert.equal(db.query('PRAGMA integrity_check').get().integrity_check,'ok');
  assert.deepEqual(db.query('PRAGMA foreign_key_check').all(),[]);
 }finally{db.close();}
});

test('物化汇总表精确秒回总数，且朴素过滤不再扫 nodes 表',()=>{
 const db=repo();try{
  const a=create(db,'folder',null,'A'),sub=create(db,'folder',a.id,'sub');
  for(let i=0;i<40;i++)create(db,i%2?'cloze':'material',i%4===0?sub.id:a.id,'卡'+i);
  const catalog=new CardCatalog(db);
  assert.equal(catalog.list({folderId:a.id}).total,40,'子树总数含子文件夹卡片');
  assert.equal(catalog.list({folderId:sub.id}).total,10);
  assert.equal(catalog.list({kinds:['cloze']}).total,20);
  assert.equal(catalog.list({folderId:a.id,kinds:['material']}).total,20);
  assert.equal(catalog.list({folderId:a.id,statuses:['new']}).total,0,'检测卡未登记时没有新卡');
  assert.equal(materializedCount(db,{kinds:['cloze'],folderId:a.id}),20);
  assert.equal(materializedCount(db,{kinds:[]}),40);

  const sqls=[],original=db.query.bind(db);
  db.query=sql=>{sqls.push(sql);return original(sql);};
  try{catalog.list({folderId:a.id,limit:5});catalog.list({kinds:['cloze'],limit:5});}finally{db.query=original;}
  const counted=sqls.filter(sql=>sql.includes('node_kind_totals'));
  assert.equal(counted.length,2,'两种朴素过滤都走物化汇总表');
  assert.ok(!counted.some(sql=>/FROM nodes n\b/.test(sql)),'汇总查询不按卡片行扫 nodes');
 }finally{db.close();}
});

test('复杂条件计数封顶后快返，未达上限仍是精确值',()=>{
 const db=repo();try{
  const a=create(db,'folder',null,'A');
  for(let i=0;i<12;i++)create(db,'cloze',a.id,'卡'+i);
  const where="WHERE n.deleted_at IS NULL AND n.kind!='folder'";
  assert.deepEqual(boundedCount(db,{where,args:[]},50),{total:12,capped:false});
  assert.deepEqual(boundedCount(db,{where,args:[]},12),{total:12,capped:false},'刚好等于上限不算封顶');
  assert.deepEqual(boundedCount(db,{where,args:[]},5),{total:5,capped:true});
  const catalog=new CardCatalog(db);
  const page=catalog.list({statuses:['new'],limit:3});
  assert.equal(page.totalCapped,undefined,'小库复杂条件不触发封顶');
  assert.equal(page.total,0);
  const bounded=catalog.list({statuses:['suspended'],limit:3});
  assert.equal(bounded.total,0);
 }finally{db.close();}
});
