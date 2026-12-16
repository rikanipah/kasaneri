const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {Repository,StudyService}=require('../dist/storage-test.cjs');
const seed=require('./seed-review-history.cjs');
const day=86400000,now=new Date(2030,0,12,12).getTime(),today=new Date(2030,0,12,4).getTime();

async function fixture(run){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'f06-manual-')),db=new Repository(dir);
 try{
  let time=now;
  const folder=db.create({kind:'folder',title:'folder'}).node.id;
  const parent=db.zones.createContainer('review','parent'),child=db.zones.createContainer('review','child',parent);
  const locked=db.zones.createContainer('review','override',child),other=db.zones.createContainer('review','other');
  const s=await StudyService.create(db,()=>time),config=s.config();
  await s.saveConfig({...config,settings:{...config.settings,rescheduleOnChange:true,loadBalance:true,dayStartHour:4,desiredRetention:.90}});
  await s.saveDeckConfig({folderId:locked,overrides:{desiredRetention:.83}});
  const read=id=>db.query('SELECT * FROM review_cards WHERE node_id=?').get(id);
  const ids=[parent,child,locked,other,child].map((deck,i)=>{
   const id=db.create({kind:'cloze',parentId:folder,title:'card'+i,content:'Q',answer:'A'}).node.id;
   s.register(id);s.setEnabled(id,true);db.zones.moveCards('review',[id],deck);
   const due=today+45*day;
   const state={...JSON.parse(read(id).state),state:2,stability:20,reps:2,difficulty:5,lastReviewAt:new Date(today-30*day),dueAt:new Date(due)};
   db.query('UPDATE review_cards SET state=?,stage=2,due_at=? WHERE node_id=?').run(JSON.stringify(state),due,id);
   if(i!==4)seed(db,id,state);
   return id;
  });
  db.query("INSERT INTO card_relations(parent_id,child_id,kind) VALUES(?,?,'memory')").run(ids[0],ids[1]);
  const writes=()=>db.query('SELECT total_changes() n').get().n;
  const snap=()=>['settings','deck_settings','review_cards','review_log','study_operations','sync_op_stream'].map(t=>db.query('SELECT * FROM '+t+' ORDER BY rowid').all());
  const global=()=>({...s.config(),settings:{...s.config().settings,desiredRetention:.95}});
  const deck=()=>({folderId:parent,overrides:{desiredRetention:.95}});
  await run({db,s,global,deck,writes,snap,read,ids,parent,child,locked,other,tick:ms=>time+=ms});
 }finally{db.close();fs.rmSync(dir,{recursive:true,force:true})}
}

for(const local of [false,true])test('手动改参只读预览、取消与原计划确认 '+(local?'单牌组':'全局'),()=>fixture(async c=>{
 const {s,db,ids,writes,snap,parent,child,locked,other,read}=c;
 const input=local?c.deck():c.global(),preview=()=>local?s.previewDeckConfig(input):s.previewConfig(input);
 const confirm=token=>local?s.confirmDeckConfig(token):s.confirmConfig(token);
 const initial=snap(),n=writes(),before=ids.map(read);
 const first=await preview();
 assert.equal(s.cancelConfigPreview(first.token),true);
 assert.equal(s.cancelConfigPreview(first.token),false);
 await assert.rejects(confirm(first.token),/失效/);
 const {summary,token}=await preview();
 assert.equal(summary.total.participating,local?2:3);
 assert.equal(summary.total.earlier,local?2:3);
 assert.equal(summary.total.newlyDue,local?2:3);
 assert.equal(summary.total.reasons['history-gap'],1);
 assert.ok(summary.decks.some(d=>d.deckId===child));
 assert.ok(!summary.decks.some(d=>d.deckId===locked));
 assert.equal(summary.decks.some(d=>d.deckId===other),!local);
 assert.equal(s.deckConfig(parent).effective.desiredRetention,.90);
 assert.deepEqual(snap(),initial);assert.equal(writes(),n);
 (local?input.overrides:input.settings).desiredRetention=.7;
 summary.total.participating=0;
 await assert.rejects(local?s.confirmConfig(token):s.confirmDeckConfig(token),/失效/);
 const query=db.query.bind(db);
 db.query=(sql,...args)=>{
  if(sql.includes('FROM review_cards k')||sql.includes('GROUP BY r.review_deck_id,r.due_at'))throw Error('确认时禁止重算');
  return query(sql,...args);
 };
 const result=await confirm(token);
 db.query=query;
 assert.equal((local?result.effective:result.settings).desiredRetention,.95);
 assert.equal(s.deckConfig(child).effective.desiredRetention,.95);
 assert.equal(s.deckConfig(locked).effective.desiredRetention,.83);
 for(const [i,id] of ids.entries()){
  if(i===4||i===2||(i===3&&local))assert.deepEqual(read(id),before[i]);
  else assert.ok(read(id).due_at<=today);
 }
 const committed=writes();
 await assert.rejects(confirm(token),/失效/);assert.equal(writes(),committed);
}));

test('关闭重排、无参数变化、过期、替换和跨学习日计划均不误写',()=>fixture(async c=>{
 const {s,global,deck,writes,tick,ids}=c;
 const n=writes(),off=global();off.settings.rescheduleOnChange=false;
 assert.equal(await s.previewConfig(off),null);
 assert.equal(await s.previewConfig(s.config()),null);
 const a=await s.previewConfig(global()),b=await s.previewDeckConfig(deck());
 await assert.rejects(s.confirmConfig(a.token),/失效/);
 tick(day);
 await assert.rejects(s.confirmDeckConfig(b.token),/失效/);
 assert.equal(writes(),n);
 const stale=await s.previewConfig(global());
 s.clearMemoryHistory(ids[0]);
 const after=writes();
 await assert.rejects(s.confirmConfig(stale.token),/失效/);
 assert.equal(writes(),after);
 assert.equal(s.config().settings.desiredRetention,.90);
}));

for(const local of [false,true])test('确认第二张卡异常时参数、排程、日志和缓存原子回滚 '+(local?'单牌组':'全局'),()=>fixture(async c=>{
 const {s,db,parent,snap}=c;
 db.db.exec("CREATE TEMP TRIGGER fail_second BEFORE UPDATE OF due_at ON review_cards WHEN (SELECT count(*) FROM review_cards WHERE due_at<"+(today+45*day)+")>0 BEGIN SELECT RAISE(ABORT,'second failed'); END");
 const initial=snap(),{token}=await(local?s.previewDeckConfig(c.deck()):s.previewConfig(c.global()));
 await assert.rejects(local?s.confirmDeckConfig(token):s.confirmConfig(token),/second failed/);
 assert.deepEqual(snap(),initial);
 assert.equal(s.config().settings.desiredRetention,.90);
 assert.equal(s.deckConfig(parent).effective.desiredRetention,.90);
}));

test('所有牌组均有本地保留率时，全局改参无需预览且普通保存不误重排',()=>fixture(async c=>{
 const {s,db,ids,global,read}=c;
 for(const deck of db.reviewDecks())await s.saveDeckConfig({folderId:deck.id,overrides:{desiredRetention:.92}});
 const before=ids.map(read),input=global();
 assert.equal(await s.previewConfig(input),null);
 await s.saveConfig(input);
 assert.deepEqual(ids.map(read),before);
 assert.equal(s.config().settings.desiredRetention,.95);
}));
test('全局确认同步改名与全文索引，目录写入失败不提交其他设置或排程',()=>fixture(async c=>{
 const {s,db,global,snap}=c;
 const id=db.ensureDefaultFolder();
 await s.hierarchyChanged();
 const title=()=>db.query('SELECT title FROM nodes WHERE id=?').get(id).title;
 const indexed=()=>db.query('SELECT title FROM nodes_substrings WHERE id=?').get(id).title;
 const initial=snap(),previous=title(),input=global();
 input.settings.defaultFolderName='New title';
 db.db.exec("CREATE TEMP TRIGGER fail_rename BEFORE UPDATE OF title ON nodes WHEN NEW.id='folder:unfiled' BEGIN SELECT RAISE(ABORT,'rename failed'); END");
 const first=await s.previewConfig(input);
 await assert.rejects(s.confirmConfig(first.token),/rename failed/);
 assert.deepEqual(snap(),initial);
 assert.equal(s.config().settings.defaultFolderName,previous);
 assert.equal(s.deckConfig(id).title,previous);
 assert.equal(title(),previous);assert.equal(indexed(),previous);
 db.db.exec('DROP TRIGGER fail_rename');
 // 目录标题 UPDATE 和旧索引 DELETE 已执行，随后清理 FTS 队列异常也必须回滚。
 db.query('INSERT OR IGNORE INTO fts_unindexed(node_id) VALUES(?)').run(id);
 db.db.exec("CREATE TEMP TRIGGER fail_index BEFORE DELETE ON fts_unindexed WHEN OLD.node_id='folder:unfiled' BEGIN SELECT RAISE(ABORT,'index failed'); END");
 const failed=await s.previewConfig(input);
 await assert.rejects(s.confirmConfig(failed.token),/index failed/);
 assert.deepEqual(snap(),initial);
 assert.equal(s.deckConfig(id).title,previous);
 assert.equal(title(),previous);assert.equal(indexed(),previous);
 db.db.exec('DROP TRIGGER fail_index');
 const second=await s.previewConfig(input);
 await s.confirmConfig(second.token);
 assert.equal(s.deckConfig(id).title,'New title');
 assert.equal(title(),'New title');assert.equal(indexed(),'New title');
}));
