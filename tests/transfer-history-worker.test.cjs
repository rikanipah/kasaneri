/** 检查跨库事务重试、增量窗口与双库快照恢复后体系和历史的引用。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const {mkdtempSync,realpathSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join,dirname,basename}=require('node:path');
const {Worker}=require('node:worker_threads');
const {CardDependencies,CardRelations,exportSelectedCardsToDirectory,mergeLibraryIntoRepository,
  Repository,DatabaseClient,StudyService,writeSnapshot,validateSnapshot,restoreSnapshot}=require('../dist/storage-test.cjs');

const count=(db,table,...bind)=>db.query('SELECT count(*) AS n FROM '+table).get(...bind).n;

// 旧库允许改名默认体系文件夹；迁移用例直接写入旧数据模拟历史库，当前界面与仓储已禁止改名。
const legacySystemDefaultTitle=(db,title)=>db.query("UPDATE system_folders SET title=?,updated_at=? WHERE id='system-folder:default'").run(title,Date.now());
const mismatch=/核验范围|checks have changed/i;

async function fixture(t) {
  const temp=realpathSync(tmpdir()),root=mkdtempSync(join(temp,'kn-transfer-proof-'));
  const source=join(root,'source'),target=join(root,'target');
  const opened=[];
  const open=dir=>{
    const db=new Repository(dir);
    opened.push(db);
    return db;
  };
  t.after(()=>{
    for(const db of opened)if(db.db.isOpen)db.close();
    const base=realpathSync(root);
    assert.equal(dirname(base),temp);
    assert.ok(basename(base).startsWith('kn-transfer-proof-'));
    rmSync(base,{recursive:true,force:true,maxRetries:4});
  });
  const db=open(source);
  db.setSetting('seedLibraryV2',true);
  const folder=db.create({kind:'folder',title:'原目录'}).node.id;
  const create=title=>db.create({kind:'material',title,parentId:folder,content:'原文'}).node.id;
  const a=create('主卡'),b=create('子卡'),other=create('保留');
  const parent=db.zones.createContainer('system','上级');
  const leaf=db.zones.createContainer('system','分类',parent);
  db.zones.moveCards('system',[a],leaf);
  db.zones.moveCards('system',[b,other],a);
  const service=await StudyService.create(db);
  const session=service.start(folder,'reading');
  const item=service.focus(b,'reading').item;
  service.grade({sessionId:session.sessionId,token:item.token,revision:item.revision,action:'read'});
  service.stop('reading');
  db.query("INSERT INTO anki_sources VALUES('anki:key',1,'{}')").run();
  db.query("INSERT INTO hist.anki_review_log VALUES('anki:key','234','5',?,234,'{}')").run(a);
  db.query("INSERT INTO external_links VALUES(?,'anki:key','card:5','{}')").run(a);
  db.db.exec("CREATE TRIGGER postpone_cleanup BEFORE DELETE ON nodes WHEN OLD.kind='material' BEGIN SELECT RAISE(ABORT,'postpone-cleanup');END");
  db.close();
  const destination=open(target);
  destination.setSetting('seedLibraryV2',true);
  destination.close();

  const worker=async(dir,fn)=>{
    const client=new DatabaseClient(new Worker(join(__dirname,'../dist/worker.cjs'),
      {workerData:{libraryDir:dir,trashDir:join(root,'trash'),locale:'en'}}),()=>{});
    try{
      await client.ready;
      return await fn(client);
    }finally{await client.close()}
  };
  const route={id:'from',sharedId:'share-from',libraryDir:source,
    destination:{id:'to',sharedId:'share-to',libraryDir:target}};
  const move=step=>worker(source,async client=>{
    const phase=join(root,'stage-'+step);
    const staged=await client.request('exportCardsStage',{ids:[a,b,a],source:route,targetLibraryDir:phase});
    assert.equal(staged.cards,2);
    assert.ok(staged.move);
    return await client.request('mergeIntoTargetLibrary',{sourceLibraryDir:phase,targetLibraryDir:target,libraryName:'资料',move:staged.move});
  });
  await assert.rejects(move(1),/postpone-cleanup/);
  const left=open(source),right=open(target);
  assert.ok(left.getNode(a)&&left.getNode(b));
  for(const name of ['reading_log','study_operations','anki_review_log']){
    assert.equal(count(left,'hist.'+name),1);
    assert.equal(count(right,'hist.'+name),1);
  }
  const mapped=right.query("SELECT id FROM nodes WHERE title='子卡'").get().id;
  assert.notEqual(mapped,b);
  const receipt=right.query("SELECT value FROM settings WHERE key GLOB 'moveReceipt:*'").get().value;
  left.db.exec('DROP TRIGGER postpone_cleanup');
  left.close();
  right.close();
  return {root,source,target,open,worker,move,a,b,other,mapped,receipt};
}

function verify(db,mapped){
  for(const schema of ['main','hist']){
    assert.deepEqual(db.query('PRAGMA '+schema+'.foreign_key_check').all(),[]);
    assert.equal(db.query('PRAGMA '+schema+'.integrity_check(1)').get().integrity_check,'ok');
  }
  assert.equal(count(db,"nodes WHERE kind='material'"),2);
  assert.deepEqual(db.zones.path('system',mapped).map(x=>x.title),['上级','分类','主卡','子卡']);
  assert.equal(count(db,'hist.reading_log r JOIN hist.study_operations o USING(event_id,node_id) WHERE r.node_id=?',mapped),1);
  assert.equal(count(db,"hist.anki_review_log h JOIN external_links x ON x.node_id=h.node_id AND x.system=h.source_key JOIN anki_sources a ON h.source_key=a.source_key"),1);
  assert.equal(count(db,"sync_op_stream WHERE kind='reading'"),1);
}

test('双库提交后源清理失败，重启只复用原目标记录，恢复快照后仍可续读与撤销',async t=>{
  const {root,source,target,open,worker,move,a,b,other,mapped}=await fixture(t);
  const result=await move(2);
  assert.equal(result.removed,2);
  const left=open(source),right=open(target);
  assert.ok(!left.getNode(a)&&!left.getNode(b));
  assert.deepEqual(left.zones.path('system',other).map(x=>x.title),['上级','分类','保留']);
  for(const name of ['reading_log','study_operations','anki_review_log'])assert.equal(count(left,'hist.'+name),0);
  assert.equal(count(left,"sync_op_stream WHERE kind='reading'"),0);
  assert.equal(count(left,"settings WHERE key GLOB 'movePending:*'"),0);
  assert.equal(count(right,"settings WHERE key GLOB 'moveReceipt:*'"),0);
  verify(right,mapped);
  const event=right.query('SELECT event_id FROM hist.reading_log WHERE node_id=?').get(mapped).event_id;
  left.close();right.close();
  const snap=await writeSnapshot(target,join(root,'backup'));
  await validateSnapshot(snap);
  const recovered=join(root,'restored');
  open(recovered).close();
  await restoreSnapshot(snap,recovered,async()=>{});
  await worker(recovered,async client=>{
    const path=await client.request('zonePath',{zone:'system',id:mapped});
    assert.deepEqual(path.map(x=>x.title),['上级','分类','主卡','子卡']);
    const page=await client.request('syncOpsStream',{sinceSeq:0,limit:64,studyChanges:1});
    assert.deepEqual(page.ops.filter(o=>o.kind==='reading').map(o=>[o.id,o.nodeId]),[[event,mapped]]);
    assert.equal(page.more,false);
    const next=await client.request('syncOpsStream',{indexId:page.indexId,sinceSeq:page.nextSeq,limit:64,studyChanges:1});
    assert.deepEqual(next.ops,[]);
  });
  const restored=open(recovered);
  verify(restored,mapped);
  const service=await StudyService.create(restored);
  service.undo(event);
  assert.ok(restored.query('SELECT undone_at FROM hist.reading_log WHERE event_id=?').get(event).undone_at);
  const original=open(target);
  assert.equal(original.query('SELECT undone_at FROM hist.reading_log WHERE event_id=?').get(event).undone_at,null);
});

for (const side of ['source','target'])for (const field of ['folder','profile'])
test('旧请求重试时拒绝变化且保留两端日志和凭据：'+side+' '+field,async t=>{
  const {source,target,open,move,a,b,receipt}=await fixture(t);
  const edited=open(side==='source'?source:target);
  const action=field==='folder'?"UPDATE system_folders SET title='改变' WHERE title='上级'":"UPDATE anki_sources SET imported_at=77";
  assert.equal(edited.query(action).run().changes,1);
  edited.close();
  await assert.rejects(move(2),mismatch);
  await assert.rejects(move(3),mismatch);
  const left=open(source),right=open(target);
  assert.ok(left.getNode(a)&&left.getNode(b));
  assert.equal(count(left,"settings WHERE key GLOB 'movePending:*'"),1);
  assert.equal(count(right,"settings WHERE key GLOB 'moveReceipt:*'"),1);
  assert.equal(right.query("SELECT value FROM settings WHERE key GLOB 'moveReceipt:*'").get().value,receipt);
  assert.equal(count(right,"nodes WHERE kind='material'"),2);
  for(const name of ['reading_log','study_operations','anki_review_log']){
    assert.equal(count(left,'hist.'+name),1);
    assert.equal(count(right,'hist.'+name),1);
  }
});

test('合入两份父卡重来记录，撤销只能触及同一容器的子卡快照', async t => {
  const tmp = realpathSync(tmpdir()), base = mkdtempSync(join(tmp,'kn-linked-transfer-'));
  const source = new Repository(join(base,'course')), target = new Repository(join(base,'destination'));
  t.after(() => {
    source.close();
    target.close();
    const clean = realpathSync(base);
    assert.equal(dirname(clean),tmp);
    assert.ok(basename(clean).startsWith('kn-linked-transfer-'));
    rmSync(clean,{recursive:true,force:true,maxRetries:4});
  });
  const folder = source.create({kind:'folder',title:'课程'}).node;
  const parent = source.create({kind:'cloze',title:'问题',parentId:folder.id,content:'问',answer:'答'}).node;
  const child = new CardRelations(source).createChild(parent.id,'关联题').node;
  source.save({id:child.id,revision:child.revision,content:'提示',answer:'解释'});
  let now = Date.UTC(2025,11,1,12);
  const service = await StudyService.create(source,()=>now);
  new CardDependencies(source).setOverride(parent.id,child.id,'require');
  const config = service.config();
  await service.saveConfig({...config,settings:{...config.settings,enableShortTerm:false,masteryReps:1,buryNew:false,buryReview:false,buryLearning:false}});
  for(const c of [parent,child]) service.setEnabled(c.id,true);
  const input = s => ({sessionId:s.sessionId,token:s.item.token,revision:s.item.revision});
  const first = service.start();
  assert.equal(first.item.id,child.id);
  service.grade({...input(first),rating:4});
  const second = service.snapshot();
  assert.equal(second.item.id,parent.id);
  service.grade({...input(second),rating:3});
  now = source.query('SELECT due_at FROM review_cards WHERE node_id=?').get(parent.id).due_at;
  const repeat = input(service.start()), [selected] = service.againDependents(repeat);
  assert.equal(selected.id,child.id);
  service.grade({...repeat,rating:1,againChildren:[{id:selected.id,revision:selected.revision}]});
  const stage = join(base,'transfer');
  assert.equal(exportSelectedCardsToDirectory(source,[parent.id,child.id],stage).reviews,4);
  const batches = [], folderTitles = [];
  for(const _ of [0,1]){
    const before = new Set(target.query('SELECT id FROM nodes').all().map(row=>row.id));
    const report = mergeLibraryIntoRepository(target,stage,'课程');
    assert.equal(report.reviews,4);
    folderTitles.push(report.folderTitle);
    const created = target.query('SELECT id,title FROM nodes').all().filter(row=>!before.has(row.id));
    const cardId = title => {
      const rows = created.filter(row=>row.title===title);
      assert.equal(rows.length,1);
      return rows[0].id;
    };
    const read = title => target.query(
      'SELECT r.* FROM hist.review_log r WHERE r.node_id=? AND r.reviewed_at=?'
    ).get(cardId(title),now);
    const p = read('问题'), c = read('关联题');
    assert.equal(JSON.parse(c.details).parentEventId,p.event_id);
    const sub = target.query('SELECT * FROM hist.study_operations WHERE event_id=?').get(c.event_id);
    assert.equal(sub.node_id,c.node_id);
    assert.equal(sub.session_id,'again-children:'+p.event_id);
    assert.equal(JSON.parse(sub.after_state).node_id,c.node_id);
    batches.push([p.event_id,c.event_id]);
  }
  assert.deepEqual(folderTitles,['(课程)','(课程)(2)']);
  assert.equal(count(target,"nodes WHERE kind='folder' AND title='课程'"),2);
  for(const title of ['问题','关联题']) assert.equal(count(target,'nodes WHERE title=?',title),2);
  assert.equal(new Set(batches.flat()).size,4);
  const merged = await StudyService.create(target,()=>now);
  merged.undo(batches[0][0]);
  for(const name of ['review_log','study_operations']){
    const stmt = target.query('SELECT undone_at FROM hist.'+name+' WHERE event_id=?');
    for(const event of batches[0]) assert.equal(stmt.get(event).undone_at,now);
    for(const event of batches[1]) assert.equal(stmt.get(event).undone_at,null);
  }
});

for (const mode of ['intact','missing','different pair','ambiguous order','outside']) {
  test('移动重试用原卡次序核对两端同级关系：'+mode, async t => {
    const temp = realpathSync(tmpdir()), base = mkdtempSync(join(temp,'kn-sibling-receipt-'));
    const source = join(base,'original'), target = join(base,'recipient');
    const opened = [];
    const open = dir => {
      const db = new Repository(dir,join(base,'trash'));
      opened.push(db);
      return db;
    };
    t.after(() => {
      for(const db of opened) if(db.db.isOpen) db.close();
      const clean = realpathSync(base);
      assert.equal(dirname(clean),temp);
      assert.ok(basename(clean).startsWith('kn-sibling-receipt-'));
      rmSync(clean,{recursive:true,force:true,maxRetries:4});
    });
    const db = open(source), receiver = open(target);
    for(const repo of [db,receiver]) repo.setSetting('seedLibraryV2',true);
    const folder = db.create({kind:'folder',title:'选定'}).node.id;
    const second = db.create({kind:'folder',title:'另外'}).node.id;
    const model = db.create({kind:'topic',title:'未选',parentId:second}).node;
    const ids = ['q85','a03','d14','z12'];
    for(const [i,id] of ids.entries()){
      const parentId = i===1?second:folder;
      db.writeSyncedNode({...model,id,parentId,folderId:parentId,title:'标题'+i,content:'proof-'+i},null);
    }
    db.query("UPDATE nodes SET title='重复标题',position=8 WHERE id IN (SELECT value FROM json_each(?))").run(JSON.stringify(ids));
    db.remove(ids[3]);
    const other = mode==='outside'?model.id:ids[1];
    new CardRelations(db).addMemoryRelation(ids[0],other,'sibling');
    db.db.exec("CREATE TRIGGER postpone BEFORE DELETE ON nodes BEGIN SELECT RAISE(ABORT,'postpone-cleanup');END");
    receiver.create({kind:'topic',title:'重复标题',parentId:receiver.ensureDefaultFolder(),content:'not imported'});
    const simulate = {
      'missing':"DELETE FROM card_relations WHERE kind='sibling';",
      'different pair':"UPDATE card_relations SET parent_id=(SELECT min(id) FROM nodes WHERE content IN ('proof-0','proof-2')),child_id=(SELECT max(id) FROM nodes WHERE content IN ('proof-0','proof-2')) WHERE kind='sibling';",
      'ambiguous order':"UPDATE nodes SET position=77 WHERE content LIKE 'proof-%';",
    }[mode];
    if(simulate) receiver.db.exec("CREATE TRIGGER old_projection AFTER INSERT ON card_relations WHEN NEW.kind='sibling' BEGIN "+simulate+' END');
    db.close();
    receiver.close();
    const route = {id:'from',sharedId:'share-from',libraryDir:source,
      destination:{id:'to',sharedId:'share-to',libraryDir:target}};
    async function move(attempt){
      const client = new DatabaseClient(new Worker(join(__dirname,'../dist/worker.cjs'),
        {workerData:{libraryDir:source,trashDir:join(base,'trash'),locale:'en'}}),()=>{});
      try{
        await client.ready;
        const phase = join(base,'stage-'+attempt);
        const staged = await client.request('exportCardsStage',{ids:[ids[1],folder,ids[0],folder],source:route,targetLibraryDir:phase});
        assert.equal(staged.cards,3);
        return await client.request('mergeIntoTargetLibrary',{sourceLibraryDir:phase,targetLibraryDir:target,libraryName:'转移',move:staged.move});
      }finally{await client.close()}
    }
    await assert.rejects(move(1),/postpone-cleanup/);
    const pending = open(source), committed = open(target);
    const receipt = committed.query("SELECT value FROM settings WHERE key GLOB 'moveReceipt:*'").get().value;
    const pair = committed.query("SELECT a.content a,b.content b FROM card_relations r JOIN nodes a ON a.id=r.parent_id JOIN nodes b ON b.id=r.child_id WHERE r.kind='sibling'").get();
    if(mode==='missing'||mode==='outside') assert.equal(pair,undefined);
    else assert.deepEqual([pair.a,pair.b].sort(),['proof-0',mode==='different pair'?'proof-2':'proof-1']);
    pending.db.exec('DROP TRIGGER postpone');
    pending.close();
    committed.close();
    const safe = mode==='intact'||mode==='outside';
    if(safe) assert.equal((await move(2)).removed,3);
    else await assert.rejects(move(2),mismatch);
    const left = open(source), right = open(target);
    assert.ok(left.getNode(model.id)&&left.getNode(ids[3],true));
    for(const id of ids.slice(0,3)) assert.equal(Boolean(left.getNode(id)),!safe);
    assert.equal(count(right,"nodes WHERE kind='topic'"),4);
    assert.equal(count(left,"settings WHERE key GLOB 'movePending:*'"),safe?0:1);
    assert.equal(right.query("SELECT value FROM settings WHERE key GLOB 'moveReceipt:*'").get()?.value,safe?undefined:receipt);
  });
}

for (const kind of ['different','pending','same','plain','other','keep']) {
  test('仅当移除会丢失已指定的默认体系分类名时拒绝：'+kind,async t=>{
    const tmp = realpathSync(tmpdir()), root = mkdtempSync(join(tmp,'kn-category-move-'));
    const source = join(root,'source'), target = join(root,'destination');
    const opened = [], pinned = 'system-folder:default';
    const open = path => {
      const db = new Repository(path,join(root,'trash'));
      opened.push(db);
      return db;
    };
    t.after(()=>{
      for(const db of opened) if(db.db.isOpen) db.close();
      const path = realpathSync(root);
      assert.equal(dirname(path),tmp);
      assert.ok(basename(path).startsWith('kn-category-move-'));
      rmSync(path,{recursive:true,force:true,maxRetries:4});
    });
    const original = open(source), receiver = open(target);
    for(const db of [original,receiver]) db.setSetting('seedLibraryV2',true);
    const id = original.create({kind:'material',title:'提取',content:'阅读',parentId:original.ensureDefaultFolder()}).node.id;
    if(kind!=='plain' && kind!=='pending') legacySystemDefaultTitle(original,'本地分类');
    if(kind==='other'){
      const other = original.zones.createContainer('system','正常分类');
      original.zones.moveCards('system',[id],other);
    }
    if(kind==='same'||kind==='plain') legacySystemDefaultTitle(receiver,kind==='same'?'本地分类':'接收分类');
    const name = db => db.query('SELECT title FROM system_folders WHERE id=?').get(pinned).title;
    const priorTitle = name(receiver);
    if(kind==='pending')
      original.db.exec("CREATE TRIGGER busy BEFORE DELETE ON nodes BEGIN SELECT RAISE(ABORT,'postpone-cleanup');END");
    if(kind==='different')
      original.db.exec("CREATE TRIGGER no_pending BEFORE INSERT ON settings WHEN NEW.key GLOB 'movePending:*' BEGIN SELECT RAISE(ABORT,'unexpected-pending');END");
    original.close();
    receiver.close();
    const stamp = (db,pattern) => db.query('SELECT value FROM settings WHERE key GLOB ?').get(pattern)?.value;
    const route = {id:'a',sharedId:'source-a',libraryDir:source,
      destination:{id:'b',sharedId:'target-b',libraryDir:target}};
    async function transfer(phase) {
      const client = new DatabaseClient(new Worker(join(__dirname,'../dist/worker.cjs'),
        {workerData:{libraryDir:source,trashDir:join(root,'trash'),locale:'en'}}),()=>{});
      try {
        await client.ready;
        const stage = join(root,'stage-'+phase);
        const batch = await client.request('exportCardsStage',{ids:[id],targetLibraryDir:stage,source:kind==='keep'?null:route});
        return await client.request('mergeIntoTargetLibrary',{
          sourceLibraryDir:stage,targetLibraryDir:target,libraryName:'分类',...(batch.move?{move:batch.move}:{})});
      } finally {await client.close()}
    }
    let oldPending,oldReceipt;
    if(kind==='pending'){
      await assert.rejects(transfer(1),/postpone-cleanup/);
      const left = open(source), right = open(target);
      oldPending = stamp(left,'movePending:*');
      oldReceipt = stamp(right,'moveReceipt:*');
      assert.ok(oldPending&&oldReceipt);
      left.db.exec('DROP TRIGGER busy');
      legacySystemDefaultTitle(left,'本地分类');
      left.close();
      right.close();
    }
    const blocked = kind==='different'||kind==='pending';
    if(blocked) await assert.rejects(transfer(2),/默认体系文件夹名称不同|default system folders have different names/i);
    else assert.equal((await transfer(2)).cards,1);
    const left = open(source), right = open(target);
    assert.equal(Boolean(left.getNode(id)),blocked||kind==='keep');
    assert.equal(stamp(left,'movePending:*'),oldPending);
    assert.equal(stamp(right,'moveReceipt:*'),oldReceipt);
    assert.equal(name(right),priorTitle);
    assert.equal(count(right,"nodes WHERE kind='material'"),kind==='different'?0:1);
    if(kind==='different'){
      assert.equal(count(right,'system_cards'),0);
      assert.equal(count(right,'memory_events'),0);
    }
  });
}

test('两次导出同时争用新暂存目录，仅首次独占创建者能写入自己的分类与卡片',async t=>{
  const temp=realpathSync(tmpdir()),root=mkdtempSync(join(temp,'kn-unique-stage-'));
  const clients=[],ids=[],stage=join(root,'stage');
  t.after(async ()=>{
    for(const client of clients)await client.close();
    const real=realpathSync(root);
    assert.equal(dirname(real),temp);
    assert.ok(basename(real).startsWith('kn-unique-stage-'));
    rmSync(real,{recursive:true,force:true,maxRetries:4});
  });
  for(let i=0;i<2;i++){
    const dir=join(root,'library-'+i),db=new Repository(dir);
    db.setSetting('seedLibraryV2',true);
    ids.push(db.create({kind:'material',title:'来源卡'+i,parentId:db.ensureDefaultFolder()}).node.id);
    legacySystemDefaultTitle(db,'专属分类'+i);
    db.close();
    const client=new DatabaseClient(new Worker(join(__dirname,'../dist/worker.cjs'),
      {workerData:{libraryDir:dir,trashDir:join(root,'trash-'+i),locale:'en'}}),()=>{});
    clients.push(client);
    await client.ready;
  }
  const outcomes=await Promise.allSettled(clients.map((client,i)=>
    client.request('exportCardsStage',{ids:[ids[i]],targetLibraryDir:stage,source:null})));
  assert.equal(outcomes.filter(x=>x.status==='fulfilled').length,1);
  assert.equal(outcomes.filter(x=>x.status==='rejected').length,1);
  const winner=outcomes.findIndex(x=>x.status==='fulfilled'),packed=new Repository(stage);
  try{
    assert.deepEqual(packed.zones.path('system',ids[winner]).map(n=>n.title),['专属分类'+winner,'来源卡'+winner]);
    assert.ok(!packed.getNode(ids[1-winner]));
    assert.equal(count(packed,'system_cards'),1);
    assert.deepEqual(packed.query('PRAGMA foreign_key_check').all(),[]);
  }finally{packed.close()}
});

for (const mode of ['absent','positive','zero','zero-null','due','interval','last-read','missing-row',
  'untouched','review','many-cards','wrong-kind','wrong-order','wrong-batch-order','wrong-id','wrong-event','wrong-card','old-card','missing-stream','same-title','swapped']) {
  test('凭据恢复严格核对已提交的阅读状态和复习流：'+mode,async t=>{
    const temp=realpathSync(tmpdir()),root=mkdtempSync(join(temp,'kn-receipt-check-'));
    const source=join(root,'source'),target=join(root,'target');
    t.after(()=>{
      const real=realpathSync(root);
      assert.equal(dirname(real),temp);
      assert.ok(basename(real).startsWith('kn-receipt-check-'));
      rmSync(real,{recursive:true,force:true,maxRetries:4});
    });
    const withDb=(dir,fn)=>{
      const db=new Repository(dir,join(root,'trash'));
      try{return fn(db)}finally{db.close()}
    };
    const review=['review','many-cards','wrong-kind','wrong-order','wrong-batch-order','wrong-id','wrong-event','wrong-card','old-card','missing-stream'].includes(mode);
    const good=['absent','positive','zero','zero-null','untouched','review','many-cards'].includes(mode);
    if(mode==='absent'){
      const bare=join(root,'bare');
      withDb(bare,db=>{
        const parentId=db.ensureDefaultFolder();
        for(const title of ['未登记甲','未登记乙'])db.create({kind:'topic',parentId,title,content:'内容'});
      });
      const active=new Repository(source);
      try{await StudyService.create(active);mergeLibraryIntoRepository(active,bare,'未登记')}finally{active.close()}
    }
    const ids=withDb(source,db=>{
      db.setSetting('seedLibraryV2',true);
      const parentId=db.ensureDefaultFolder();
      const ids=mode==='absent'?Array.from(db.query("SELECT id FROM nodes WHERE kind='topic' LIMIT 2").iterate(),row=>row.id):
        Array.from({length:mode==='many-cards'?129:2},(_,i)=>db.create({kind:review?'cloze':'topic',parentId,title:'题'+i,content:'正文'+i,answer:'答案'}).node.id);
      if(mode!=='absent'){
        const due=mode==='due'||mode==='zero'?0:19,interval=['interval','zero','zero-null'].includes(mode)?0:23;
        const last=mode==='last-read'||mode==='zero'?0:null;
        db.query('INSERT INTO reading_state(node_id,due_at,interval_ms,last_read_at) VALUES(?,?,?,?)').run(ids[0],due,interval,last);
      }
      if(mode==='untouched')db.query("INSERT INTO hist.study_operations(event_id,session_id,node_id,kind,reviewed_at,before_state,after_state) VALUES('local','local-session',?,'snapshot',100,'{}','{}')").run(ids[0]);
      if(review){
        const log=db.query('INSERT INTO hist.review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details) VALUES(?,?,?,3,?,?,?,?)');
        for(let i=0;i<(good||mode==='wrong-batch-order'?129:2);i++){
          const id=ids[['review','wrong-order','wrong-batch-order'].includes(mode)?0:i%ids.length],state=JSON.stringify({state:2,dueAt:'2026-01-02T00:00:00.000Z',cardId:id});
          log.run('event-'+i,id,mode.includes('order')?100+i:100,'ts-fsrs/6.0.0:FSRS-6',state,state,'{}');
          db.sync.appendSyncOp('review','event-'+i);
        }
      }
      db.db.exec("CREATE TRIGGER busy BEFORE DELETE ON nodes BEGIN SELECT RAISE(ABORT,'postpone-cleanup');END");
      return ids;
    });
    withDb(target,db=>{
      db.setSetting('seedLibraryV2',true);
      const projection={
        due:['reading_state','UPDATE reading_state SET due_at=42;'],
        interval:['reading_state','UPDATE reading_state SET interval_ms=86400000;'],
        'last-read':['reading_state','UPDATE reading_state SET last_read_at=NULL;'],
        'missing-row':['reading_state','DELETE FROM reading_state;'],
        'missing-stream':['sync_op_stream',"DELETE FROM sync_op_stream WHERE kind='review';"],
        'wrong-order':['sync_op_stream',"UPDATE sync_op_stream SET seq=CASE WHEN NEW.seq=1 THEN 99 ELSE 2 END WHERE seq=NEW.seq;"],
        'wrong-batch-order':['sync_op_stream',"UPDATE sync_op_stream SET seq=CASE WHEN NEW.seq=128 THEN 130 ELSE 129 END WHERE NEW.seq>=128 AND seq=NEW.seq;"],
        'wrong-kind':['sync_op_stream',"UPDATE sync_op_stream SET kind='reading' WHERE kind='review';"],
        'wrong-id':['sync_op_stream',"UPDATE sync_op_stream SET event_id='old-'||NEW.event_id WHERE seq=NEW.seq;"],
        'wrong-card':['hist.review_log','UPDATE review_log SET node_id=NEW.node_id;'],
        'old-card':['hist.review_log',"UPDATE review_log SET after_state=json_set(after_state,'$.cardId','old-card');"],
        'same-title':['nodes',"UPDATE nodes SET content='另一张卡' WHERE kind='topic';"],
        swapped:['nodes',"UPDATE nodes SET position=CASE WHEN id=NEW.id THEN NEW.position-1 ELSE NEW.position END WHERE kind='topic' AND (SELECT count(*) FROM nodes WHERE kind='topic')=2;"],
      }[mode];
      const inject=(table,sql)=>db.db.exec('CREATE TRIGGER '+(table.startsWith('hist.')?'hist.':'')+'old_projection AFTER INSERT ON '+table+' BEGIN '+sql+' END');
      if(projection)inject(...projection);
      if(mode==='wrong-event')for(const table of ['hist.review_log','sync_op_stream'])inject(table,"UPDATE "+table.replace('hist.','')+" SET event_id='x-'||NEW.event_id WHERE event_id=NEW.event_id;");
    });
    const route={id:'from',sharedId:'share-a',libraryDir:source,destination:{id:'to',sharedId:'share-b',libraryDir:target}};
    async function move(attempt){
      const client=new DatabaseClient(new Worker(join(__dirname,'../dist/worker.cjs'),{workerData:{libraryDir:source,trashDir:join(root,'trash'),locale:'en'}}),()=>{});
      try{
        await client.ready;
        const stage=join(root,'stage-'+attempt);
        const batch=await client.request('exportCardsStage',{ids,source:route,targetLibraryDir:stage});
        return await client.request('mergeIntoTargetLibrary',{sourceLibraryDir:stage,targetLibraryDir:target,libraryName:'转移',move:batch.move});
      }finally{await client.close()}
    }
    const records=()=>[source,target].map(dir=>withDb(dir,db=>{
      const rows=table=>Array.from(db.query('SELECT * FROM '+table+' ORDER BY rowid').iterate());
      return {proof:db.query("SELECT key,value FROM settings WHERE key GLOB 'moveReceipt:*' OR key GLOB 'movePending:*'").get(),
        cards:rows("nodes WHERE kind<>'folder'"),state:rows('reading_state'),logs:rows('hist.review_log'),stream:rows('sync_op_stream')};
    }));
    await assert.rejects(move(0),/postpone-cleanup/);
    withDb(source,db=>db.db.exec('DROP TRIGGER busy'));
    const pair=records();
    for(const side of pair){assert.ok(side.proof);assert.equal(side.cards.length,ids.length)}
    if(mode==='absent')for(const side of pair)assert.equal(side.state.length,0);
    if(mode==='wrong-batch-order')assert.deepEqual(pair[1].logs.slice(-2).map(r=>pair[1].stream.find(s=>s.event_id===r.event_id).seq),[130,129]);
    if(!good){
      for(const attempt of [1,2]){await assert.rejects(move(attempt),mismatch);assert.deepEqual(records(),pair)}
      return;
    }
    assert.equal((await move(1)).removed,ids.length);
    const [left,right]=records();
    assert.equal(left.cards.length,0);assert.equal(left.proof,undefined);
    assert.deepEqual(right,{...pair[1],proof:undefined});
    assert.equal(right.stream.length,review?129:0);
  });
}
