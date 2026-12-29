// ===== 1.13 垃圾桶：删除→列表→恢复→彻底删除，以及阶段式清理 =====
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,mkdirSync,readdirSync}=require('node:fs'),os=require('node:os');
const {join,resolve}=require('node:path');
const {Repository,StudyService,normalizeSettings}=require('../dist/storage-test.cjs');

function repo(){
 const directory=mkdtempSync(join(os.tmpdir(),'trash-'));
 return new Repository(join(directory,'library'),join(directory,'trash'));
}

test('删除进垃圾桶、可恢复、可彻底删除，清理按阶段收敛',async()=>{
 const db=repo();try{
  const service=await StudyService.create(db,()=>Date.now());
  const folder=db.create({kind:'folder',title:'牌组'}).node;
  const card=db.create({parentId:folder.id,kind:'cloze',title:'题目'}).node;
  db.save({id:card.id,revision:0,content:'问题',answer:'答案'});

  // 删除 → 图标里出现，节点变为软删除
  db.remove(card.id);
  assert.equal(db.getNode(card.id),null,'删除后目录里不可见');
  const list=db.trashList();
  assert.equal(list.length,1);assert.equal(list[0].nodeId,card.id);
  assert.equal(list[0].title,'题目');

  // 恢复 → 回到原父级
  const restored=db.trashRestore(card.id);
  assert.equal(restored.parentId,folder.id);
  assert.ok(db.getNode(card.id),'恢复后目录里可见');
  assert.equal(db.trashList().length,0);

  // 再删除并彻底删除
  db.remove(card.id);
  db.trashPurge(card.id);
  assert.equal(db.query('SELECT count(*) n FROM nodes WHERE id=?').get(card.id).n,0,'彻底删除后节点消失');
  assert.equal(db.trashList().length,0);

  // 阶段式清理：造 6 张卡，其中 4 张在 20 天前同一天删除、2 张在 40 天前
  const day=86400000,now=Date.now();
  const ids=[];
  for(let i=0;i<6;i++){
   const node=db.create({parentId:folder.id,kind:'cloze',title:'清理 '+i}).node;
   db.save({id:node.id,revision:0,content:'问题',answer:'答案'});
   db.remove(node.id);ids.push(node.id);
  }
  const old=now-40*day,recentStart=now-20*day;
  for(const id of ids.slice(0,4))db.query('UPDATE trash SET deleted_at=? WHERE node_id=?').run(recentStart+ids.indexOf(id)*1000,id);
  for(const id of ids.slice(4))db.query('UPDATE trash SET deleted_at=? WHERE node_id=?').run(old,id);
  const result=db.trashCleanup(now,30);
  // 只看保留天数：40 天的 2 张永久删除，20 天的 4 张全部保留（不再阶梯式抽样）
  assert.equal(result.purged,2);
  assert.equal(db.trashList().length,4,'清理后剩 4 条');
 }finally{db.close();}
});

test('默认文件夹不可删除：清空只保留默认文件夹与日记恢复空壳，内容同批进垃圾桶并原层级恢复',()=>{
 const db=repo();try{
  const defaultId=db.ensureDefaultFolder();
  const topic=db.create({parentId:defaultId,kind:'topic',title:'默认里的主题'}).node;
  const card=db.create({parentId:topic.id,kind:'cloze',title:'默认里的卡片'}).node;
  db.save({id:card.id,revision:0,content:'问题',answer:'答案'});
  const sub=db.create({parentId:defaultId,kind:'folder',title:'默认里的子文件夹'}).node;
  const subCard=db.create({parentId:sub.id,kind:'cloze',title:'子文件夹里的卡片'}).node;
  db.save({id:subCard.id,revision:0,content:'问题',answer:'答案'});
  assert.throws(()=>db.remove(defaultId),/默认文件夹不能删除/);
  assert.throws(()=>db.remove(defaultId,'single'),/默认文件夹不能删除/);

  const result=db.clearFolder(defaultId);
  assert.equal(result.cleared,4);
  const kept=db.getNode(defaultId);
  assert.ok(kept,'默认文件夹本体保留');
  assert.equal(kept.title,'默认');assert.equal(kept.position,-999999);
  const shells=db.children({parentId:defaultId}).items;
  assert.deepEqual(shells.map(item=>item.title).sort(),['恢复','日记'],'只保留两个附属默认文件夹空壳');
  for(const id of [topic.id,card.id,sub.id,subCard.id])assert.equal(db.getNode(id),null,'内容一起进垃圾桶');
  assert.ok(db.trashGet(defaultId),'默认文件夹留一条批次记录');
  assert.equal(Number(db.query('SELECT count(*) n FROM trash WHERE parent_id=?').get(defaultId).n),4,'一起清空的 4 项记在同一个批次里');

  db.trashRestore(defaultId);
  assert.equal(db.getNode(topic.id).parentId,defaultId);assert.equal(db.getNode(card.id).parentId,topic.id);
  assert.equal(db.getNode(sub.id).parentId,defaultId);assert.equal(db.getNode(subCard.id).parentId,sub.id);
  assert.equal(db.getNode(card.id).folderId,defaultId);
  assert.equal(Number(db.query("SELECT count(*) n FROM nodes WHERE kind='folder' AND deleted_at IS NULL").get().n),4,'恢复不产生重名或多余文件夹');
  assert.equal(Number(db.query("SELECT count(*) n FROM nodes WHERE kind='folder' AND title='默认' AND deleted_at IS NULL").get().n),1);
  assert.equal(db.trashList().length,0);assert.deepEqual(db.query('PRAGMA foreign_key_check').all(),[]);
 }finally{db.close();}
});

test('过期清理只删除回收站卡片，保留默认文件夹和后来新建的卡片',()=>{
 const db=repo();try{
  const defaultId=db.ensureDefaultFolder();
  const deleted=db.create({parentId:defaultId,kind:'topic',title:'已删除'}).node;
  db.clearFolder(defaultId);
  const active=db.create({parentId:defaultId,kind:'topic',title:'后来新建'}).node;
  assert.throws(()=>db.trashPurge(defaultId),/垃圾桶里没有这张卡片/);
  assert.throws(()=>db.trashPurge(active.id),/垃圾桶里没有这张卡片/);
  const cleanupAt=Number(db.trashGet(defaultId).deletedAt)+2*86400000;
  assert.equal(db.trashCleanup(cleanupAt,1).purged,1);
  assert.equal(db.getNode(defaultId).title,'默认');
  assert.equal(db.getNode(active.id).parentId,defaultId);
  assert.equal(db.query('SELECT id FROM nodes WHERE id=?').get(deleted.id),undefined);
  assert.deepEqual(db.query('PRAGMA foreign_key_check').all(),[]);
 }finally{db.close();}
});

test('彻底删除未能提交时保留垃圾桶里的数据库记录和 Markdown 快照',()=>{
 const db=repo();try{
  const folder=db.create({kind:'folder',title:'回滚牌组'}).node;
  const card=db.create({parentId:folder.id,kind:'topic',title:'保留快照'}).node;
  db.remove(card.id);
  const snapshots=readdirSync(db.trashDir).filter(name=>name.endsWith('-'+card.id+'.md'));
  assert.equal(snapshots.length,1);
  db.db.exec('CREATE TABLE test_retention(node_id TEXT REFERENCES nodes(id) DEFERRABLE INITIALLY DEFERRED)');
  db.query('INSERT INTO test_retention(node_id) VALUES(?)').run(card.id);
  assert.throws(()=>db.trashPurge(card.id),/FOREIGN KEY constraint failed/);
  assert.ok(db.trashGet(card.id));
  assert.ok(readdirSync(db.trashDir).includes(snapshots[0]));
 }finally{db.close();}
});

test('彻底删除移除卡片本身的复习、待办和导入历史，并保留其他牌组与已移出的摘录',async()=>{
 const db=repo();try{
  const removed=db.create({kind:'folder',title:'待删除牌组'}).node;
  const remaining=db.create({kind:'folder',title:'保留牌组'}).node;
  const first=db.create({parentId:removed.id,kind:'cloze',title:'删除检测卡'}).node;
  const second=db.create({parentId:remaining.id,kind:'cloze',title:'保留检测卡'}).node;
  for(const card of [first,second])db.save({id:card.id,revision:0,content:'问题',answer:'答案'});
  const material=db.create({parentId:removed.id,kind:'topic',title:'待办来源'}).node;
  const saved=db.save({id:material.id,revision:0,content:'来源正文',answer:''});
  const extract=db.create({parentId:material.id,kind:'material',from:0,to:2,revision:saved.revision}).node;
  db.move(extract.id,remaining.id);
  assert.equal(db.getNode(extract.id).sourceId,material.id);

  const reviewDeck=db.zones.createContainer('review','独立牌组');
  const service=await StudyService.create(db);
  for(const card of [first,second,material,extract])service.register(card.id);
  db.zones.moveCards('review',[first.id,second.id],reviewDeck);
  service.setPushEnabled(extract.id,false);
  for(const [folder,card] of [[removed,first],[remaining,second]]){
   await service.saveDeckConfig({folderId:folder.id,overrides:{desiredRetention:.9}});
   service.setEnabled(card.id,true);
   const review=service.startDeck(folder.id);
   assert.equal(review.item.id,card.id);
   service.grade({sessionId:review.sessionId,token:review.item.token,revision:review.item.revision,rating:3});
  }
  const reading=service.start(null,'reading');assert.equal(reading.item.id,material.id);
  service.grade({sessionId:reading.sessionId,token:reading.item.token,revision:reading.item.revision,action:'read'});
  db.query('INSERT INTO anki_sources VALUES(?,?,?)').run('fixture',Date.now(),'{}');
  for(const card of [first,second])db.query('INSERT INTO anki_review_log VALUES(?,?,?,?,?,?)')
   .run('fixture',card.id,card.id,card.id,Date.now(),'{}');

  db.remove(removed.id);db.trashPurge(removed.id);
  for(const table of ['review_log','anki_review_log']){
   assert.deepEqual(db.query(`SELECT node_id FROM ${table}`).all().map(row=>row.node_id),[second.id]);
  }
  assert.deepEqual(db.query('SELECT node_id FROM study_operations WHERE kind=?').all('fsrs').map(row=>row.node_id),[second.id]);
  assert.deepEqual(new Set(db.query('SELECT node_id FROM study_operations WHERE kind=?').all('schedule').map(row=>row.node_id)),
    new Set([second.id,extract.id]));
  assert.equal(db.query('SELECT count(*) n FROM reading_log').get().n,0);
  assert.deepEqual(db.query('SELECT folder_id FROM deck_settings').all().map(row=>row.folder_id),[remaining.id]);
  assert.ok(db.query('SELECT source_key FROM anki_sources').get());
  assert.equal(db.zones.path('review',second.id).at(-1).parentId,reviewDeck);
  assert.equal(db.getNode(extract.id).parentId,remaining.id);
  assert.equal(db.getNode(extract.id).sourceId,null);
  assert.equal(db.getNode(extract.id).content,'来源');
  assert.equal(db.query('SELECT id FROM nodes WHERE id=?').get(removed.id),undefined);
  assert.deepEqual(db.query('PRAGMA foreign_key_check').all(),[]);
 }finally{db.close();}
});

test('删除文件夹＝整棵子树一起进垃圾桶，恢复后树形与复习历史原样回来',async()=>{
 const db=repo();try{
  const service=await StudyService.create(db,()=>Date.now());
  const a=db.create({kind:'folder',title:'外层'}).node;
  const inner=db.create({kind:'folder',title:'内层',parentId:a.id}).node;
  const topic=db.create({kind:'topic',title:'主题',parentId:a.id}).node;
  const card=db.create({kind:'cloze',title:'卡片',parentId:inner.id}).node;
  db.save({id:card.id,revision:0,content:'问题',answer:'答案'});service.register(card.id);service.setEnabled(card.id,true);
  const snapshot=service.start(a.id,'cards');assert.equal(snapshot.item.id,card.id);
  service.grade({sessionId:snapshot.sessionId,token:snapshot.item.token,revision:snapshot.item.revision,rating:4});
  const logs=db.query('SELECT * FROM review_log').all(),state=db.query('SELECT state FROM review_cards WHERE node_id=?').get(card.id).state;

  db.remove(a.id);
  for(const id of [a.id,inner.id,topic.id,card.id])assert.equal(db.getNode(id),null,'整棵子树一起进垃圾桶');
  assert.equal(db.query('SELECT count(*) n FROM review_log').get().n,logs.length,'复习历史不随删除消失');
  assert.equal(Number(db.trashList().find(item=>item.nodeId===a.id).childCount),3);

  db.trashRestore(a.id);
  assert.equal(db.getNode(a.id).parentId,null,'顶级文件夹恢复到根上');
  assert.equal(db.getNode(inner.id).parentId,a.id);assert.equal(db.getNode(topic.id).parentId,a.id);
  assert.equal(db.getNode(card.id).parentId,inner.id,'嵌套层级原样保留');
  assert.equal(db.getNode(card.id).content,'问题');
  assert.equal(db.query('SELECT state FROM review_cards WHERE node_id=?').get(card.id).state,state);
  assert.equal(Number(db.query('SELECT enabled FROM review_cards WHERE node_id=?').get(card.id).enabled),1,'恢复后重新加入复习');
  assert.deepEqual(db.query('SELECT * FROM review_log').all(),logs);
  assert.equal(db.trashList().length,0);
  assert.deepEqual(db.query('PRAGMA foreign_key_check').all(),[]);
  assert.equal(Number(db.query("SELECT count(*) n FROM nodes WHERE kind='folder' AND deleted_at IS NULL").get().n),2,'恢复不产生多余文件夹');
 }finally{db.close();}
});

test('仅删除文件夹：子级上移到同级，卡片落进「默认」，撤销后原样回到文件夹',()=>{
 const db=repo();try{
  const add=(kind,parentId,title)=>db.create({kind,parentId,title}).node;
  const deck=add('folder',null,'牌组'),inner=add('folder',deck.id,'子文件夹');
  const card=add('topic',inner.id,'卡'),deep=add('folder',inner.id,'更深');
  db.remove(inner.id,'single');
  assert.equal(db.getNode(inner.id),null,'文件夹本身进垃圾桶');
  assert.equal(db.getNode(card.id).parentId,deck.id,'卡片上移到同级');
  assert.equal(db.getNode(deep.id).parentId,deck.id,'子文件夹上移到同级');
  assert.equal(db.getNode(card.id).folderId,deck.id,'卡片仍归在上级牌组');
  db.trashRestore(inner.id);
  assert.equal(db.getNode(card.id).parentId,inner.id,'撤销后卡片回到文件夹里');
  assert.equal(db.getNode(deep.id).parentId,inner.id,'撤销后子文件夹回到文件夹里');

  // 顶级文件夹没有上级：子文件夹回到根，卡片移入「默认」
  const top=add('folder',null,'顶级'),leaf=add('topic',top.id,'顶级卡'),sub=add('folder',top.id,'顶级子夹');
  db.remove(top.id,'single');
  assert.equal(db.getNode(sub.id).parentId,null,'子文件夹到根上');
  assert.equal(db.getNode(leaf.id).parentId,'folder:unfiled','卡片移入默认文件夹');
  db.trashRestore(top.id);
  assert.equal(db.getNode(leaf.id).parentId,top.id,'撤销后卡片回到顶级文件夹');
  assert.equal(db.getNode(sub.id).parentId,top.id,'撤销后子文件夹回到顶级文件夹');
  assert.deepEqual(db.query('PRAGMA foreign_key_check').all(),[]);
 }finally{db.close();}
});

test('「默认」文件夹不能删除，只能清空',()=>{
 const db=repo();try{
  db.ensureDefaultFolder();
  assert.throws(()=>db.remove('folder:unfiled','single'),/默认文件夹不能删除/);
  assert.throws(()=>db.remove('folder:unfiled','branch'),/默认文件夹不能删除/);
 }finally{db.close();}
});

test('仅删除此卡提升直接子卡，恢复时重建原树，彻底删除不清理被提升的子卡',()=>{
 const db=repo();try{
  const add=(kind,parentId,title)=>db.create({kind,parentId,title}).node;
  const deck=add('folder',null,'牌组'),outer=add('topic',deck.id,'外层'),parent=add('topic',outer.id,'父卡');
  const child=add('topic',parent.id,'子卡'),grandchild=add('topic',child.id,'孙卡');
  db.remove(parent.id,'single');
  assert.equal(db.getNode(parent.id),null);
  assert.equal(db.getNode(child.id).parentId,outer.id);
  assert.equal(db.getNode(grandchild.id).parentId,child.id);
  assert.deepEqual(db.trashList().map(row=>row.nodeId),[parent.id]);
  db.trashRestore(parent.id);
  assert.equal(db.getNode(parent.id).parentId,outer.id);
  assert.equal(db.getNode(child.id).parentId,parent.id);
  assert.equal(db.getNode(grandchild.id).parentId,child.id);
  db.remove(parent.id);
  assert.equal(db.getNode(grandchild.id),null);
  db.trashRestore(parent.id);
  assert.equal(db.getNode(child.id).parentId,parent.id);
  db.remove(parent.id,'single');
  db.trashPurge(parent.id);
  assert.equal(db.getNode(child.id).parentId,outer.id);
  assert.equal(db.getNode(grandchild.id).parentId,child.id);
 }finally{db.close();}
});

test('删除恢复沿用原队列开关，覆盖同步删除、子树、旧条目与清除后恢复',async()=>{
 const db=repo();try{
  let now=Date.now()-86400000;
  const service=await StudyService.create(db,()=>now);
  const folder=db.create({kind:'folder',title:'合成队列'}).node;
  await service.hierarchyChanged();
  const {id}=db.create({parentId:folder.id,kind:'cloze',title:'待办检测卡',content:'问',answer:'答'}).node;
  service.register(id);
  const flags=()=>['review_cards','reading_state'].map(table=>db.query('SELECT enabled FROM '+table+' WHERE node_id=?').get(id).enabled);
  const snapshot=()=>db.query('SELECT review,reading FROM sync_content_deleted_schedule WHERE node_id=?').get(id);
  service.setEnabled(id,true);now+=1000;service.setEnabled(id,false);
  assert.deepEqual(flags(),[0,1]);
  db.transaction(()=>db.removeSyncedNode(db.getNode(id)));
  assert.deepEqual(flags(),[0,0]);assert.deepEqual({...snapshot()},{review:0,reading:1});
  db.trashRestore(id);assert.deepEqual(flags(),[0,1]);assert.ok(!snapshot());
  db.remove(folder.id);db.trashRestore(folder.id);assert.deepEqual(flags(),[0,1]);assert.ok(!snapshot());
  db.remove(id);db.query('DELETE FROM sync_content_deleted_schedule WHERE node_id=?').run(id);
  db.trashRestore(id);assert.deepEqual(flags(),[1,0]);
  await service.hierarchyChanged();now+=1000;
  service.start(null,'cards');const q=service.focus(id,'cards');
  service.grade({sessionId:q.sessionId,revision:q.item.revision,token:q.item.token,rating:3});service.stop('cards');
  const logs=()=>db.query('SELECT count(*) AS n FROM review_log WHERE node_id=?').get(id).n;
  assert.equal(logs(),1);now+=1000;service.clearMemoryHistory(id);assert.equal(logs(),0);
  const state=()=>db.query('SELECT state FROM review_cards WHERE node_id=?').get(id).state;
  const cleared=state();
  db.remove(id);db.trashRestore(id);
  assert.equal(logs(),0);assert.equal(state(),cleared);assert.deepEqual(flags(),[1,0]);assert.ok(!snapshot());
 }finally{db.close();}
});

test('默认回收站按完整七天过期，保留旧库显式配置',()=>{
 const db=repo();try{
  assert.equal(normalizeSettings({}).trashRetentionDays,7);
  assert.equal(normalizeSettings({trashRetentionDays:30}).trashRetentionDays,30);
  const card=db.create({parentId:db.ensureDefaultFolder(),kind:'topic',title:'七天边界'}).node;
  db.remove(card.id);
  const end=Number(db.trashGet(card.id).deletedAt)+7*86400000;
  assert.equal(db.trashCleanup(end-1).purged,0);
  assert.ok(db.trashGet(card.id));
  assert.equal(db.trashCleanup(end).purged,1);
  assert.equal(db.trashCleanup(end).purged,0);
 }finally{db.close();}
});

test('自动清理到期记录失败时保留回收站快照，解除阻塞后再次清理',t=>{
 const db=repo();try{
  const card=db.create({parentId:db.ensureDefaultFolder(),kind:'topic',title:'保留副本'}).node;
  db.remove(card.id);
  const files=()=>readdirSync(db.trashDir).filter(name=>name.endsWith('-'+card.id+'.md'));
  assert.equal(files().length,1);
  db.db.exec('CREATE TABLE keep_trash(node_id TEXT REFERENCES nodes(id) DEFERRABLE INITIALLY DEFERRED)');
  db.query('INSERT INTO keep_trash(node_id) VALUES(?)').run(card.id);
  const end=Number(db.trashGet(card.id).deletedAt)+8*86400000;
  const errors=t.mock.method(console,'error',()=>{});
  assert.equal(db.trashCleanup(end).purged,0);
  assert.equal(errors.mock.calls[0].arguments[0],'[trash-cleanup-purge]');
  assert.ok(db.trashGet(card.id));
  assert.equal(files().length,1);
  db.db.exec('DROP TABLE keep_trash');
  assert.equal(db.trashCleanup(end).purged,1);
  assert.equal(files().length,0);
 }finally{db.close();}
});

test('跨批独立删除：恢复或清除父级都不影响先前删除的子树',()=>{
 const db=repo();try{
  const parent=db.create({kind:'folder',title:'上层'}).node;
  const child=db.create({kind:'topic',parentId:parent.id,title:'独立子卡'}).node;
  const leaf=db.create({kind:'topic',parentId:child.id,title:'后代'}).node;
  db.remove(child.id);
  db.remove(parent.id);
  db.trashRestore(parent.id);
  assert.equal(db.getNode(child.id),null);
  db.remove(parent.id);db.trashPurge(parent.id);
  assert.equal(db.trashList().some(item=>item.nodeId===child.id),true);
  db.trashRestore(child.id);
  assert.equal(db.getNode(db.getNode(child.id).parentId).title,'恢复');
  assert.equal(db.getNode(leaf.id).parentId,child.id);
  assert.equal(db.getNode(leaf.id).folderId,db.getNode(child.id).folderId);
  assert.deepEqual(db.query('PRAGMA foreign_key_check').all(),[]);
 }finally{db.close()}
});
