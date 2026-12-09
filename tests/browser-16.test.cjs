// ===== 1.6 新增测试：浏览表头排序键 与 待办停用（已暂停）卡片状态 =====
// 对应改动：storage/catalog.ts（stateExpr / 排序白名单）、renderer/browser.ts（表头点击排序）。
// 其他 AI 接手时：新增排序键必须同时改 catalog.ts 白名单与 browser.ts 的 columns 常量。
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,mkdirSync}=require('node:fs'),os=require('node:os');
const {join,resolve}=require('node:path');
const {Repository,StudyService,CardCatalog}=require('../dist/storage-test.cjs');

function repo(){return new Repository(mkdtempSync(join(os.tmpdir(),'browser16-')));}

test('new sort keys kind/folder/state/reps work and paused-push state is exposed',async()=>{
 const db=repo();let now=Date.now()+60000;try{
  const service=await StudyService.create(db,()=>now),catalog=new CardCatalog(db,()=>now);
  const a=db.create({kind:'folder',title:'乙组'}).node,b=db.create({kind:'folder',title:'甲组'}).node;
  const make=(parentId,kind,title,content,answer)=>{const n=db.create({parentId,kind,title}).node;db.save({id:n.id,revision:0,content,answer});service.register(n.id);return n;};
  const topic=make(a.id,'topic','主题卡','正文',''),mat=make(a.id,'material','材料卡','正文',''),cloze=make(b.id,'cloze','检测卡','问题','答案');
  service.setEnabled(cloze.id,true);service.setPushEnabled(mat.id,false);
  // 1.199：材料卡待办停用 → 状态列归到 'suspended'（已暂停；单独的「停止」状态已取消），且能被状态筛选筛出
  const rows=catalog.list({sort:'created',direction:'asc'}).items;
  assert.equal(rows.find(r=>r.id===mat.id).state,'suspended');
  assert.equal(rows.find(r=>r.id===topic.id).state,'push');
  assert.equal(rows.find(r=>r.id===cloze.id).state,'new');
  assert.equal(catalog.list({status:'suspended'}).total,1);
  assert.equal(catalog.list({status:'suspended'}).items[0].id,mat.id);
  // ①：kind 排序按 topic(0) < material(1) < cloze(2)
  const byKind=catalog.list({sort:'kind',direction:'asc'}).items.map(r=>r.kind);
  assert.deepEqual(byKind,['topic','material','cloze']);
  // ①：folder 排序：同文件夹的卡片必须相邻，正反序互为镜像（中文按码点序，不断言具体先后）
  const folderAsc=catalog.list({sort:'folder',direction:'asc'}).items.map(r=>r.id);
  const folderDesc=catalog.list({sort:'folder',direction:'desc'}).items.map(r=>r.id);
  assert.deepEqual(folderDesc,[...folderAsc].reverse());
  assert.equal(Math.abs(folderAsc.indexOf(topic.id)-folderAsc.indexOf(mat.id)),1);
  // ①：state / reps 排序可执行且总数稳定
  assert.equal(catalog.list({sort:'state',direction:'desc'}).total,3);
  assert.equal(catalog.list({sort:'reps',direction:'asc'}).total,3);
  // ①：标题正反序互为镜像
  const asc=catalog.list({sort:'title',direction:'asc'}).items.map(r=>r.id);
  const desc=catalog.list({sort:'title',direction:'desc'}).items.map(r=>r.id);
  assert.deepEqual(desc,[...asc].reverse());
 }finally{db.close();}
});
