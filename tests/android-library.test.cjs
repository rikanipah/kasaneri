/** 对照安卓 PortableLibrary.write 的公开文件布局，仅使用隔离合成数据。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { createHash } = require('node:crypto');
const {
  importLibraryAsNew, extractLibraryPackage, packDirectoryToZipStream, Repository,
  readLibraryRegistry, StudyService, writeBackupPackage, mergeLibraryIntoRepository, openLibraryV48,
} = require('../dist/storage-test.cjs');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const bytes = Buffer.from('%PDF-1.4\n% synthetic\n%%EOF');
const asset = digest(bytes);
const now = Date.now() - 60000;
const origin = { read: 1, later: 1, sort: 1, paused: false };
const deckId = 'review-deck:qa';
const folderId = 'folder:test';

function card(id, kind) {
  return { id, kind, title: '标题' + id, content: '测试正文', answer: '', priority: 5, revision: 1,
    folderId, parentId: folderId, enabled: false, readingEnabled: true, readingOrigin: origin,
    dueAt: now, readingDueAt: now, readingIntervalMs: 86400000, readingReps: 0,
    buriedUntil: 0, stage: 0, state: {}, tags: [], lapses: 0 };
}

async function fixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'kn-mobile-import-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true, maxRetries: 3}));
  const state = join(root, 'state'), data = join(root, 'data');
  let sequence = 0;
  async function pack(edit = () => {}) {
    const dir = join(root, 'pkg-' + sequence++);
    const file = dir + '.kn';
    fs.mkdirSync(join(dir, 'assets'), {recursive: true});
    const a = { ...card('a', 'topic'), tags: ['中文'], content: '原件 ![[asset:' + asset + ']]' };
    const b = { ...card('b', 'material'), parentId: 'a', systemFolderId: 'system-folder:qa',
      readingPoints: [{id:'p', name:'段落', section:'question', ranges:[{start:0,end:2}]}] };
    const c = { ...card('c', 'cloze'), deckId, enabled: true, readingEnabled: false, answer: a.content };
    const snapshot = {
      cards: [b, a, c], priorityScale:'ascending-v1',
      folders:[{id:folderId,title:'合成',position:1,parentId:'folder:unfiled'}],
      decks:[{id:deckId,title:'牌组',position:1,parentId:null}],
      systemFolders:[{id:'system-folder:qa',title:'体系',position:1,parentId:null}],
      settings:{readingPerDay:39,syncSecret:'不可带入'},deckSettings:{[deckId]:{newPerDay:12}},
      relations:[{parentId:'b',childId:'a',kind:'related'}],
      prerequisites:[{dependentId:'b',prerequisiteId:'a'}],logs:[],readingLogs:[],
    };
    const grades = [];
    fs.writeFileSync(join(dir,'assets',asset),bytes);
    edit(snapshot,grades,dir);
    const raw = JSON.stringify(snapshot), events = JSON.stringify(grades);
    const meta = {format:'kn-android-2',name:'数学 / 日本語',snapshot:digest(raw),reviews:digest(events)};
    for(const [key,body] of Object.entries({snapshot:raw,reviews:events,manifest:JSON.stringify(meta)}))
      fs.writeFileSync(join(dir,key+'.json'),body);
    await packDirectoryToZipStream(dir,file);
    return file;
  }
  return {root,state,data,pack,load:(path,adopt=true)=>importLibraryAsNew(state,data,path,undefined,adopt)};
}

test('安卓手动备份独立导入，保留三区、层级、标签、阅读点、关联和去重附件，重新打包可读', async t => {
  const {root,pack,load,state} = await fixture(t);
  const source = await pack(), hash=digest(fs.readFileSync(source));
  const {created} = await load(source);
  assert.equal(created.displayName,'数学 / 日本語');
  assert.equal(created.syncEnabled,false);
  assert.equal(readLibraryRegistry(state).libraries.find(x=>x.id===created.id).displayName,created.displayName);
  const lib=join(created.path,'library');
  const db = new Repository(lib);
  try {
    assert.equal(db.getNode('b').parentId,'a');
    assert.equal(db.getNode('a').content,db.getNode('c').answer);
    assert.match(db.getNode('a').content,/!\[\[asset:/);
    assert.equal(db.getAsset(asset).mime,'application/pdf');
    assert.equal(db.query('SELECT count(*) n FROM node_assets').get().n,2);
    assert.equal(db.query('SELECT tag FROM node_tags').get().tag,'中文');
    assert.equal(db.query('SELECT folder_id FROM system_cards').get().folder_id,'system-folder:qa');
    assert.equal(db.query('SELECT review_deck_id FROM review_cards').get().review_deck_id,deckId);
    assert.equal(db.query('SELECT kind FROM card_relations').get().kind,'related');
    assert.equal(db.query('SELECT prerequisite_id FROM card_dependency_overrides').get().prerequisite_id,'a');
    assert.equal(db.getSetting('cardReadingPoints:b')[0].name,'段落');
    assert.equal(db.getSetting('studySettings').readingPerDay,39);
    assert.ok(!db.getSetting('studySettings').syncSecret && !db.getSetting('syncSecret'));
    assert.deepEqual(db.getSetting('syncSettings').peers,[]);
    const service=await StudyService.create(db);
    const {sessionId,item}=service.start(null,'cards');
    assert.equal(item.id,'c');
    service.grade({sessionId,token:item.token,revision:item.revision,rating:3});
    assert.equal(db.query('SELECT reps FROM review_cards').get().reps,1);
  } finally { db.close(); }
  const backup=await writeBackupPackage(lib,'合成',root,()=>{});
  const copy=await load(backup);
  assert.notEqual(copy.created.sharedId,created.sharedId);
  const restored=new Repository(join(copy.created.path,'library'));
  try { assert.equal(restored.getAsset(asset).id,asset); } finally { restored.close(); }
  assert.equal(digest(fs.readFileSync(source)),hash);
  const second=await load(source,false);
  const other=new Repository(join(second.created.path,'library'));
  try {
    assert.notEqual(other.getSetting('studySettings').readingPerDay,39);
    assert.equal(other.query('SELECT count(*) n FROM deck_settings').get().n,0);
  } finally {other.close();}
});

test('重复导入同一安卓包显示名顺延(2)，新库身份独立且原库原名不变', async t => {
  const {state,pack,load} = await fixture(t);
  const source = await pack(), hash = digest(fs.readFileSync(source));
  const first = await load(source);
  assert.equal(first.created.displayName, '数学 / 日本語');
  const second = await load(source);
  assert.equal(second.created.displayName, '数学 / 日本語(2)');
  assert.notEqual(second.created.id, first.created.id);
  assert.notEqual(second.created.sharedId, first.created.sharedId);
  assert.notEqual(second.created.path, first.created.path);
  assert.equal(second.created.syncEnabled, false);
  const registry = readLibraryRegistry(state);
  const kept = registry.libraries.find(x => x.id === first.created.id);
  assert.equal(kept.name, first.created.name);
  assert.equal(kept.displayName, '数学 / 日本語');
  assert.equal(kept.sharedId, first.created.sharedId);
  assert.equal(kept.path, first.created.path);
  assert.equal(registry.libraries.find(x => x.id === second.created.id).displayName, '数学 / 日本語(2)');
  assert.equal(digest(fs.readFileSync(source)), hash);
});

test('安卓回收站回传桌面保留原删除时间、父链、队列和独占附件', async t => {
  const {pack,load} = await fixture(t);
  const source = await pack(s => {
    s.offlineTrash = [...s.folders,...s.cards].map(item => ({...item,trashAt:now}));
    s.cards = [];
    s.folders = [];
  });
  const {created} = await load(source);
  const db = new Repository(join(created.path, 'library'));
  try {
    assert.equal(db.trashList().length,4);
    assert.equal(db.trashGet('b').parentId,folderId);
    assert.equal(db.trashGet('b').deletedAt,now);
    assert.equal(db.query('SELECT enabled FROM review_cards WHERE node_id=?').get('c').enabled,0);
    db.trashRestore(folderId);
    assert.equal(db.trashList().length,0);
    assert.equal(db.getNode('b').parentId,'a');
    assert.ok(db.getNode('c').answer.includes(asset));
    assert.equal(db.query('SELECT enabled FROM review_cards WHERE node_id=?').get('c').enabled,1);
  } finally { db.close(); }
  for (const edit of [
    s=>s.offlineTrash=[{...s.cards[0],trashAt:now}],
    s=>s.offlineTrash=[{...s.cards.pop(),trashAt:-1}],
    s=>s.offlineTrash=[{...s.folders.pop(),trashAt:now}],
  ]) await assert.rejects(load(await pack(edit)));
});

test('安卓单独恢复内层目录再回传，剩余卡片仍由外层批次恢复', async t => {
  const {pack,load}=await fixture(t);
  const partial = (s,batch='outer') => {
    s.offlineTrash=[{id:'outer',title:'外层',parentId:null,position:3,trashAt:now},
      ...s.cards.map(c=>({...c,trashAt:now,...(c.parentId===folderId?{trashBatchRoot:batch}:{})}))];
    s.cards=[];
  };
  const {created}=await load(await pack(s=>partial(s)));
  const db=new Repository(join(created.path,'library'));
  try {
    assert.equal(db.trashList().length,4);
    assert.equal(db.trashGet('b').parentId,'outer');
    db.trashRestore('outer');
    assert.equal(db.trashList().length,0);
    assert.equal(db.getNode('b').parentId,'a');
    assert.equal(db.getNode('a').parentId,folderId);
    assert.equal(db.getNode(folderId).parentId,'folder:unfiled');
    assert.equal(db.getAsset(asset).mime,'application/pdf');
  } finally {db.close();}
  for (const bad of ['missing','a','b','folder:unfiled']) await assert.rejects(load(await pack(s=>partial(s,bad))),undefined,bad);
  await assert.rejects(load(await pack(s=>{partial(s);s.offlineTrash[0].trashAt--;})));
});

test('安卓回收站保留天数随独立库恢复，不带入设备凭据', async t => {
  const {pack,load}=await fixture(t);
  for (const days of [7,30,3650]) {
    const file=await pack(s=>{s.settings.trashRetentionDays=days;});
    const {created}=await load(file);
    const db=new Repository(join(created.path,'library'));
    try {
      const settings=db.getSetting('studySettings');
      assert.equal(settings.trashRetentionDays,days);
      assert.equal(settings.syncSecret,undefined);
    } finally {db.close();}
  }
  for (const days of [6,7.5,3651,'30']) {
    const file=await pack(s=>{s.settings.trashRetentionDays=days;});
    await assert.rejects(load(file));
  }
});

test('安卓连续清空默认目录后回传，旧批次和新批次均可恢复', async t => {
  const {pack,load}=await fixture(t);
  const home='folder:unfiled';
  const file=await pack(s=>{
    s.offlineDefaultTrashAt=now;
    s.offlineTrash=[...s.folders,...s.cards].map(item=>({...item,trashAt:now-100}));
    s.offlineTrash[0].trashDefaultBranch=true;
    s.offlineTrash.push({id:'second',parentId:home,title:'第二批',position:3,trashAt:now});
    s.cards=[];
    s.folders=[{id:home,parentId:null,title:'默认',position:-999999}];
  });
  const {created}=await load(file);
  const db=new Repository(join(created.path,'library'));
  try {
    assert.equal(db.trashList().length,5);
    assert.equal(db.trashGet('b').deletedAt,now-100);
    db.trashRestore(home);
    assert.equal(db.getNode('second').parentId,home);
    assert.equal(db.getNode('b').parentId,'a');
    assert.equal(db.trashList().length,0);
    assert.deepEqual(db.query('PRAGMA foreign_key_check').all(),[]);
  } finally {db.close();}
});

test('安卓清空默认目录后回传，恢复整枝并保留后来新建的目录', async t => {
  const {pack,load}=await fixture(t);
  const home='folder:unfiled';
  const file=await pack(s=>{
    s.offlineDefaultTrashAt=now;
    s.offlineTrash=[...s.folders,...s.cards].map(item=>({...item,trashAt:now}));
    s.cards=[];
    s.folders=[{id:home,parentId:null,title:'默认',position:-999999},
      {id:'later',parentId:home,title:'后来新增',position:3}];
  });
  const {created}=await load(file);
  const db=new Repository(join(created.path,'library'));
  try {
    assert.equal(db.trashGet(home).deletedAt,now);
    assert.equal(db.getNode(home).title,'默认');
    assert.equal(db.trashList().length,4);
    assert.equal(db.getNode('b'),null);
    db.trashRestore(home);
    assert.equal(db.getNode('later').parentId,home);
    assert.equal(db.getNode(folderId).parentId,home);
    assert.equal(db.getNode('b').parentId,'a');
    assert.equal(db.trashList().length,0);
    assert.deepEqual(db.query('PRAGMA foreign_key_check').all(),[]);
  } finally {db.close();}
});

test('安卓仅删除父卡后独立回传，桌面只接回仍在提升位置的子卡', async t => {
  const {pack,load}=await fixture(t);
  for (const moved of [false,true]) {
    const file=await pack(s=>{
      const [child,parent,other]=s.cards;
      child.parentId=moved ? other.id : folderId;
      s.offlineTrash=[{...parent,trashAt:now,trashChildren:[{id:child.id,parentId:folderId}]}];
      s.cards=[child,other];
    });
    const {created}=await load(file);
    const db=new Repository(join(created.path,'library'));
    try {
      assert.equal(db.trashList().length,1);
      assert.equal(db.getNode('b').parentId,moved?'c':folderId);
      db.trashRestore('a');
      assert.equal(db.getNode('b').parentId,moved?'c':'a');
      assert.equal(db.trashList().length,0);
    } finally {db.close();}
  }
});

test('安卓工作文件、损坏包和无法还原的记录均不改变已登记库',async t=>{
  const {root,state,pack,load}=await fixture(t);
  const source=await pack();
  const {created}=await load(source);
  const registry=readLibraryRegistry(state);
  const from=join(created.path,'library','library.sqlite');
  const hash=digest(fs.readFileSync(from));
  const directory=join(root,'working.kn');
  fs.writeFileSync(directory,'{"format":"kn-android-3"}\n[]\n{}');
  await assert.rejects(load(directory),/工作目录文件/);
  await assert.rejects(extractLibraryPackage(directory,false),/工作目录文件/);
  for(const edit of [
    (s,g,dir)=>fs.writeFileSync(join(dir,'assets',asset),'broken'),
    (s,g,dir)=>fs.unlinkSync(join(dir,'assets',asset)),
    (s,g,dir)=>fs.writeFileSync(join(dir,'extra'),'unsupported'),
    s=>s.cards.push(s.cards[0]),
    s=>s.cards[0].parentId='b',
    s=>s.cards[0].systemFolderId='unknown',
    s=>s.logs.push({eventId:'missing'}),
    s=>s.cards[0].readingPointsProtected=true,
    s=>s.cards[1].content='![[asset:bad]]',
  ]) await assert.rejects(load(await pack(edit)));
  assert.deepEqual(readLibraryRegistry(state),registry);
  assert.equal(digest(fs.readFileSync(from)),hash);
});

test('安卓 .kn 备份可直接合并到已有桌面资料库，隔离默认/导入(1)与参数并保留卡片、标签、附件和复习记录', async t => {
  const { root, pack } = await fixture(t);
  const due = now + 3 * 86400000;
  const source = await pack((s, g) => {
    const c = s.cards[2];
    const st = reviewedClozeState('c', due);
    Object.assign(c, { stage: 2, dueAt: due, algorithmVersion: v6, state: st });
    g.push({
      id: 'merge-rev-c',
      kind: 'fsrs',
      nodeId: 'c',
      reviewedAt: now,
      rating: 3,
      algorithmVersion: v6,
      beforeState: '{}',
      afterState: JSON.stringify(st),
      details: '{}',
      undoneAt: null,
    });
    s.logs.push({ eventId: 'merge-rev-c', nodeId: 'c', reviewedAt: now, rating: 3, undoneAt: null });
  });

  const targetDir = join(root, 'target-lib');
  const { repository: target } = await openLibraryV48(targetDir, join(root, 'target-backup'), now);
  try {
    target.setSetting('studySettings', { readingPerDay: 22, desiredRetention: 0.85 });
    const home = target.ensureDefaultFolder();
    const existing = target.create({
      kind: 'topic',
      parentId: home,
      title: '目标已有卡',
      content: '目标正文',
    }).node;

    const extracted = await extractLibraryPackage(source, false);
    let report1;
    try {
      assert.equal(extracted.android, true);
      assert.equal(extracted.libraryName, '数学 / 日本語');
      report1 = mergeLibraryIntoRepository(target, extracted.libraryDir, extracted.libraryName, false, true);
    } finally {
      await extracted.cleanup();
    }

    assert.equal(report1.folderTitle, '导入(1)');
    assert.equal(report1.cards, 3);
    assert.equal(report1.assets, 1);
    const batch1 = target.getNode(report1.folderId);
    assert.equal(batch1.parentId, 'folder:unfiled');
    assert.equal(batch1.title, '导入(1)');

    // 目标库原有数据与全局参数零污染
    assert.equal(target.getNode(existing.id).content, '目标正文');
    assert.equal(target.getSetting('studySettings').readingPerDay, 22);
    assert.equal(target.getSetting('studySettings').desiredRetention, 0.85);
    assert.equal(target.getSetting('studySettings').syncSecret, undefined);
    assert.equal(target.query('SELECT count(*) n FROM deck_settings').get().n, 0);
    assert.deepEqual(target.query('PRAGMA foreign_key_check').all(), []);

    // 卡片层级、标签、附件与复习记录完整保留
    const mergedA = target.query("SELECT id,content FROM nodes WHERE title='标题a' AND deleted_at IS NULL").get();
    const mergedB = target.query("SELECT id,parent_id FROM nodes WHERE title='标题b' AND deleted_at IS NULL").get();
    const mergedC = target.query("SELECT id FROM nodes WHERE title='标题c' AND deleted_at IS NULL").get();
    assert.ok(mergedA && mergedB && mergedC);
    assert.equal(mergedB.parent_id, mergedA.id);
    assert.equal(target.query('SELECT tag FROM node_tags WHERE node_id=?').get(mergedA.id).tag, '中文');
    const savedAsset = target.getAsset(asset);
    assert.equal(savedAsset.mime, 'application/pdf');
    assert.deepEqual(fs.readFileSync(join(targetDir, 'assets', savedAsset.relativePath)), bytes);
    const revRow = target
      .query('SELECT algorithm_version,stage,due_at,stability,difficulty FROM review_cards WHERE node_id=?')
      .get(mergedC.id);
    assert.equal(revRow.algorithm_version, v6);
    assert.equal(revRow.stage, 2);
    assert.equal(revRow.due_at, due);
    assert.equal(revRow.stability, 3.5);
    assert.equal(revRow.difficulty, 4.2);
    assert.equal(target.query('SELECT count(*) n FROM hist.review_log WHERE node_id=?').get(mergedC.id).n, 1);

    // 二次合入采用来源参数时顺延为 默认/导入(2)，来源牌组参数隔离在导入牌组内，仍不改写目标全局参数
    const extracted2 = await extractLibraryPackage(source, false);
    let report2;
    try {
      report2 = mergeLibraryIntoRepository(target, extracted2.libraryDir, extracted2.libraryName, true, true);
    } finally {
      await extracted2.cleanup();
    }
    assert.equal(report2.folderTitle, '导入(2)');
    assert.equal(target.getNode(report2.folderId).parentId, 'folder:unfiled');
    assert.equal(target.getSetting('studySettings').readingPerDay, 22);
    assert.equal(target.getSetting('studySettings').syncSecret, undefined);
    const overrides = target
      .query('SELECT overrides FROM deck_settings')
      .all()
      .map(r => JSON.parse(r.overrides));
    assert.ok(overrides.some(o => o.newPerDay === 12));
    assert.deepEqual(target.query('PRAGMA foreign_key_check').all(), []);
  } finally {
    target.close();
  }
});

test('安卓评分和阅读记录保持原事件编号、时间、排程以及已撤销状态',async t=>{
  const {pack,load}=await fixture(t);
  const due=now+600000;
  function seed(s,g){
    const [b,,c]=s.cards;
    const state={cardId:'c',state:1,reps:1,lapses:0,learningStep:1,scheduledDays:0,stability:2.3,
      difficulty:2.4,dayLearning:0,dueAt:new Date(due).toISOString(),lastReviewAt:new Date(now).toISOString()};
    Object.assign(c,{state,stage:1,dueAt:due});
    const grade={id:'grade',kind:'fsrs',nodeId:'c',reviewedAt:now,rating:3,algorithmVersion:'ts-fsrs/6.0.0:FSRS-6',
      beforeState:'{}',afterState:JSON.stringify(state),details:'{}',undoneAt:null};
    g.push(grade,{...grade,id:'undo',undoneAt:now+1});
    s.logs=g.map(({id,nodeId,reviewedAt,rating,undoneAt})=>({eventId:id,nodeId,reviewedAt,rating,undoneAt}));
    Object.assign(b,{readingReps:1,readingLastAt:now,readingDueAt:due});
    const result={action:'read',count:1,at:now,due,priority:5,days:Array(11).fill(1),progress:0,anchor:now};
    s.readingLogs.push({eventId:'read',nodeId:'b',reviewedAt:now,action:'read',todo:{version:1,origin,baseline:null,result}});
  }
  const {created}=await load(await pack(seed));
  const db=new Repository(join(created.path,'library'));
  try {
    assert.equal(db.query("SELECT due_at FROM review_cards WHERE node_id='c'").get().due_at,due);
    assert.equal(db.query("SELECT rating FROM hist.review_log WHERE event_id='grade'").get().rating,3);
    assert.equal(db.query("SELECT undone_at FROM hist.review_log WHERE event_id='undo'").get().undone_at,now+1);
    assert.equal(db.query("SELECT reviewed_at FROM hist.reading_log WHERE event_id='read'").get().reviewed_at,now);
    assert.equal(db.query("SELECT last_read_at FROM reading_state WHERE node_id='b'").get().last_read_at,now);
  } finally {db.close();}
  const v7='ts-fsrs/6.0.0:FSRS-7';
  for(const explicit of [false,true]){
    const current=await load(await pack((s,g)=>{
      seed(s,g);
      g[0].algorithmVersion=v7;
      s.cards[2].state.scheduledDays=10/1440;
      g[0].afterState=JSON.stringify(s.cards[2].state);
      if(explicit)s.cards[2].algorithmVersion=v7;
    }));
    const restored=new Repository(join(current.created.path,'library'));
    try {
      const row=restored.query("SELECT algorithm_version,last_review_at,due_at,scheduled_days,stability,difficulty FROM review_cards WHERE node_id='c'").get();
      assert.equal(row.algorithm_version,v7);
      assert.equal(row.last_review_at,now);
      assert.equal(row.scheduled_days,10/1440);
      assert.equal(row.stability,2.3);
      assert.equal(row.difficulty,2.4);
      assert.equal(row.due_at,due);
      assert.equal(restored.query("SELECT algorithm_version FROM hist.review_log WHERE event_id='grade'").get().algorithm_version,v7);
      assert.equal(restored.query("SELECT algorithm_version FROM hist.review_log WHERE event_id='undo'").get().algorithm_version,'ts-fsrs/6.0.0:FSRS-6');
    }finally{restored.close();}
  }
  await assert.rejects(load(await pack((s,g)=>{seed(s,g);s.cards[2].algorithmVersion=v7;})));
  await assert.rejects(load(await pack((s,g)=>{seed(s,g);g[1].algorithmVersion='unknown';})));
  await assert.rejects(load(await pack(s=>{s.cards[2].algorithmVersion='unknown';})));
  await assert.rejects(load(await pack((s,g)=>{seed(s,g);g[0].rating=1;})));
  await assert.rejects(load(await pack((s,g)=>{seed(s,g);s.readingLogs[0].todo.result.days=[];})));
});

function heldCards(s) {
  const [b,a,c]=s.cards;
  const paused={...card('p','cloze'),readingOrigin:{...origin,paused:true},deckId};
  const disabled=card('d','cloze');
  s.cards.push(paused,disabled);
  for(const [item,source] of [[a,'todo'],[b,'completed'],[c,'review'],[paused,'pausedTodo'],[disabled,'disabled']]){
    Object.assign(item,{enabled:false,readingEnabled:false,retentionSource:source});
    item.tags.push('hold');
  }
  b.readingLastAt=now;
  s.readingLogs.push({eventId:'complete',nodeId:'b',reviewedAt:now,action:'dismiss'});
}

test('安卓留存随独立库和再次备份保留，取消时恢复原排程，重新留存采用最新队列',async t=>{
  const {pack,load,root}=await fixture(t);
  const {created}=await load(await pack(heldCards),false);
  const lib=join(created.path,'library');
  const copy=await load(await writeBackupPackage(lib,'留存',root,()=>{}));
  const selected=join(root,'selected');
  const source=new Repository(lib);
  try {
    const {exportSelectedCardsToDirectory}=require('../dist/storage-test.cjs');
    exportSelectedCardsToDirectory(source,[folderId],selected);
  } finally {source.close();}
  for(const path of [lib,join(copy.created.path,'library'),selected]){
    const db=new Repository(path);
    try{
      const service=await StudyService.create(db);
      assert.equal(db.query("SELECT count(*) n FROM hist.study_operations").get().n,0);
      const review=()=>({...db.query("SELECT state,due_at,review_deck_id FROM review_cards WHERE node_id='c'").get()});
      const schedule=review();
      assert.equal(schedule.review_deck_id,deckId);
      for(const id of ['a','b','c','p','d']){
        const before=service.nodeState(id);
        assert.ok(before.hold && !before.reviewEnabled && !before.pushEnabled,id);
        service.setHold(id,false);
        const after=service.nodeState(id);
        assert.equal(after.hold,false,id);
        assert.equal(after.reviewEnabled,id==='c',id);
        assert.equal(after.pushEnabled,id==='a'||id==='p',id);
        assert.equal(after.dismissed,id==='b',id);
        assert.equal(after.dueAt,now,id);
      }
      assert.deepEqual(review(),schedule);
      assert.equal(db.getSetting('todoOrigin:p').paused,true);
      assert.equal(db.query("SELECT tag FROM node_tags WHERE node_id='a'").get().tag,'中文');
      service.setEnabled('c',false);
      service.setHold('c',true);
      assert.equal(db.reading.holdEvidence('c',true).status,'todo');
      service.setHold('c',false);
      assert.ok(service.nodeState('c').pushEnabled && !service.nodeState('c').reviewEnabled);
    } finally {db.close();}
  }
});

test('拒绝留存标签、原队列、卡型或完成记录冲突的安卓包，登记库不变',async t=>{
  const {pack,load,state}=await fixture(t);
  await load(await pack());
  const registry=readLibraryRegistry(state);
  for(const change of [
    s=>delete s.cards[0].retentionSource,
    s=>s.cards[1].tags.pop(),
    s=>s.cards[1].readingEnabled=true,
    s=>s.cards[2].enabled=true,
    s=>s.cards[1].retentionSource='review',
    s=>s.cards[2].retentionSource='completed',
    s=>s.cards[2].retentionSource='pausedTodo',
    s=>s.cards[3].retentionSource='todo',
    s=>s.cards[3].readingReps=1,
    s=>s.cards[0].retentionSource='unknown',
    s=>s.readingLogs.length=0,
    s=>s.readingLogs[0].reviewedAt++,
    s=>s.readingLogs[0].undoneAt=now+1,
  ]) await assert.rejects(load(await pack(s=>{heldCards(s);change(s);})),/未导入/);
  assert.deepEqual(readLibraryRegistry(state),registry);
});

test('安卓留存改型后回传，已停用的复习排程须有原评价，取消只建立新待办',async t=>{
  const {pack,load,root,state}=await fixture(t);
  const due=now+86400000;
  function seed(s,g){
    const c=s.cards[2];
    const memory={cardId:'c',state:2,reps:1,lapses:0,learningStep:0,scheduledDays:1,stability:2.3,
      difficulty:2.4,dayLearning:0,dueAt:new Date(due).toISOString(),lastReviewAt:new Date(now).toISOString()};
    Object.assign(c,{kind:'topic',answer:'',state:memory,stage:2,dueAt:due,enabled:false,
      retentionSource:'convertedReview',tags:['hold']});
    g.push({id:'converted',kind:'fsrs',nodeId:'c',reviewedAt:now,rating:3,algorithmVersion:'ts-fsrs/6.0.0:FSRS-6',
      beforeState:'{}',afterState:JSON.stringify(memory),details:'{}',undoneAt:null});
    s.logs.push({eventId:'converted',nodeId:'c',reviewedAt:now,rating:3});
  }
  const {created}=await load(await pack(seed),false);
  const lib=join(created.path,'library');
  const copy=await load(await writeBackupPackage(lib,'留存改型',root,()=>{}));
  for(const path of [lib,join(copy.created.path,'library')]){
    const db=new Repository(path);
    try{
      const service=await StudyService.create(db);
      const review=()=>({...db.query("SELECT state,due_at,review_deck_id,enabled,eligible,node_alive_cloze FROM review_cards WHERE node_id='c'").get()});
      const prior=review();
      assert.equal(prior.review_deck_id,deckId);
      assert.equal(prior.due_at,due);
      assert.equal(prior.eligible,0);
      assert.equal(prior.node_alive_cloze,0);
      assert.equal(prior.enabled,0);
      assert.equal(db.query("SELECT count(*) n FROM hist.review_log WHERE node_id='c'").get().n,1);
      assert.equal(db.reading.holdEvidence('c',true).status,'review');
      service.setHold('c',false);
      assert.ok(service.nodeState('c').pushEnabled && !service.nodeState('c').reviewEnabled);
      assert.deepEqual(review(),prior);
      service.setHold('c',true);
      assert.equal(db.reading.holdEvidence('c',true).status,'todo');
    }finally{db.close();}
  }
  const registry=readLibraryRegistry(state);
  for(const edit of [
    (s,g)=>{s.logs=[];g.length=0;},
    s=>s.cards[2].state.stability++,
    s=>s.cards[2].enabled=true,
    s=>s.cards[2].retentionSource='review',
    s=>s.cards[2].answer='冲突',
    s=>s.cards[2].readingOrigin={...origin,paused:true},
  ])await assert.rejects(load(await pack((s,g)=>{seed(s,g);edit(s,g);})),/未导入/);
  assert.deepEqual(readLibraryRegistry(state),registry);
});

const v6 = 'ts-fsrs/6.0.0:FSRS-6';

function reviewedClozeState(id, due, overrides = {}) {
  return {
    cardId: id,
    state: 2,
    reps: 2,
    lapses: 0,
    learningStep: 0,
    scheduledDays: 3,
    stability: 3.5,
    difficulty: 4.2,
    stabilityFast: 3.5,
    dueAt: new Date(due).toISOString(),
    lastReviewAt: new Date(now).toISOString(),
    scheduleStatus: 'review',
    dayLearning: 0,
    finalIntervalDays: 3,
    algorithmIntervalDays: 3.1,
    algorithmRoundedDays: 3,
    algorithmDueAt: new Date(due).toISOString(),
    ...overrides,
  };
}

test('安卓对新检测卡设置复习到期日后回传，保持 stage=0 与新到期日并可重新打包', async t => {
  const { pack, load, root } = await fixture(t);
  const futureDue = now + 3 * 86400000;
  for (const explicitState of [false, true]) {
    const file = await pack(s => {
      const c = s.cards[2];
      c.dueAt = futureDue;
      c.stage = 0;
      c.state = explicitState
        ? {
            cardId: 'c',
            state: 0,
            reps: 0,
            lapses: 0,
            learningStep: 0,
            scheduledDays: 0,
            stability: 0,
            difficulty: 0,
            dueAt: new Date(futureDue).toISOString(),
            lastReviewAt: null,
            scheduleStatus: 'new',
            dayLearning: 0,
          }
        : {};
    });
    const { created } = await load(file);
    const lib = join(created.path, 'library');
    const copy = await load(await writeBackupPackage(lib, '新卡改期', root, () => {}));
    for (const path of [lib, join(copy.created.path, 'library')]) {
      const db = new Repository(path);
      try {
        await StudyService.create(db);
        const row = db.query("SELECT stage,due_at,reps,lapses,state FROM review_cards WHERE node_id='c'").get();
        assert.equal(row.stage, 0);
        assert.equal(row.due_at, futureDue);
        assert.equal(row.reps, 0);
        assert.equal(row.lapses, 0);
        assert.equal(Date.parse(JSON.parse(row.state).dueAt), futureDue);
      } finally {
        db.close();
      }
    }
  }
});

test('安卓对已复习检测卡和学习中检测卡调整到期日后回传，保留 FSRS-6 记忆与复习历史', async t => {
  const { pack, load, root } = await fixture(t);
  const origDue = now + 3 * 86400000;
  const overrideDue = now + 10 * 86400000;
  const learnOrigDue = now + 600000;
  const learnOverrideDue = now + 2 * 86400000;
  const file = await pack((s, g) => {
    const c = s.cards[2];
    const latestReview = reviewedClozeState('c', origDue);
    Object.assign(c, {
      stage: 2,
      dueAt: overrideDue,
      algorithmVersion: v6,
      state: { ...latestReview, dueAt: new Date(overrideDue).toISOString(), finalIntervalDays: 10 },
    });
    g.push({
      id: 'rev-c',
      kind: 'fsrs',
      nodeId: 'c',
      reviewedAt: now,
      rating: 3,
      algorithmVersion: v6,
      beforeState: '{}',
      afterState: JSON.stringify(latestReview),
      details: '{}',
      undoneAt: null,
    });
    s.logs.push({ eventId: 'rev-c', nodeId: 'c', reviewedAt: now, rating: 3, undoneAt: null });

    const learnLatest = reviewedClozeState('l', learnOrigDue, {
      state: 1,
      reps: 1,
      learningStep: 1,
      scheduledDays: 0,
      scheduleStatus: 'learning',
      dayLearning: 0,
      finalIntervalDays: 10 / 1440,
    });
    const learnCard = {
      ...card('l', 'cloze'),
      deckId,
      enabled: true,
      readingEnabled: false,
      stage: 1,
      dueAt: learnOverrideDue,
      algorithmVersion: v6,
      state: {
        ...learnLatest,
        dueAt: new Date(learnOverrideDue).toISOString(),
        finalIntervalDays: 2,
        dayLearning: 1,
      },
    };
    s.cards.push(learnCard);
    g.push({
      id: 'rev-l',
      kind: 'fsrs',
      nodeId: 'l',
      reviewedAt: now,
      rating: 2,
      algorithmVersion: v6,
      beforeState: '{}',
      afterState: JSON.stringify(learnLatest),
      details: '{}',
      undoneAt: null,
    });
    s.logs.push({ eventId: 'rev-l', nodeId: 'l', reviewedAt: now, rating: 2, undoneAt: null });
  });
  const { created } = await load(file);
  const lib = join(created.path, 'library');
  const copy = await load(await writeBackupPackage(lib, '已复习改期', root, () => {}));
  for (const path of [lib, join(copy.created.path, 'library')]) {
    const db = new Repository(path);
    try {
      await StudyService.create(db);
      const rowC = db
        .query("SELECT algorithm_version,stage,due_at,reps,stability,difficulty,state FROM review_cards WHERE node_id='c'")
        .get();
      assert.equal(rowC.algorithm_version, v6);
      assert.equal(rowC.stage, 2);
      assert.equal(rowC.due_at, overrideDue);
      assert.equal(rowC.reps, 2);
      assert.equal(rowC.stability, 3.5);
      assert.equal(rowC.difficulty, 4.2);
      assert.equal(JSON.parse(rowC.state).dueAt, new Date(overrideDue).toISOString());
      assert.equal(JSON.parse(rowC.state).finalIntervalDays, 10);
      assert.equal(db.query("SELECT count(*) n FROM hist.review_log WHERE node_id='c'").get().n, 1);

      const rowL = db.query("SELECT stage,due_at,day_learning,stability FROM review_cards WHERE node_id='l'").get();
      assert.equal(rowL.stage, 1);
      assert.equal(rowL.due_at, learnOverrideDue);
      assert.equal(rowL.day_learning, 1);
      assert.equal(rowL.stability, 3.5);
      assert.equal(db.query("SELECT count(*) n FROM hist.review_log WHERE node_id='l'").get().n, 1);
    } finally {
      db.close();
    }
  }
});

test('安卓对已复习检测卡执行重置复习后回传，归零当前状态并保留复习历史', async t => {
  const { pack, load, root } = await fixture(t);
  const origDue = now + 3 * 86400000;
  const resetDue = now + 1000;
  for (const explicitFresh of [false, true]) {
    const file = await pack((s, g) => {
      const c = s.cards[2];
      const latestReview = reviewedClozeState('c', origDue, { lapses: 1 });
      Object.assign(c, {
        stage: 0,
        lapses: 0,
        dueAt: resetDue,
        state: explicitFresh
          ? {
              cardId: 'c',
              state: 0,
              reps: 0,
              lapses: 0,
              learningStep: 0,
              scheduledDays: 0,
              stability: 0,
              stabilityFast: 0,
              difficulty: 0,
              dueAt: new Date(resetDue).toISOString(),
              lastReviewAt: null,
              scheduleStatus: 'new',
              dayLearning: 0,
            }
          : {},
      });
      g.push({
        id: 'rev-reset',
        kind: 'fsrs',
        nodeId: 'c',
        reviewedAt: now,
        rating: 1,
        algorithmVersion: v6,
        beforeState: '{}',
        afterState: JSON.stringify(latestReview),
        details: '{}',
        undoneAt: null,
      });
      s.logs.push({ eventId: 'rev-reset', nodeId: 'c', reviewedAt: now, rating: 1, undoneAt: null });
    });
    const { created } = await load(file);
    const lib = join(created.path, 'library');
    const copy = await load(await writeBackupPackage(lib, '重置复习', root, () => {}));
    for (const path of [lib, join(copy.created.path, 'library')]) {
      const db = new Repository(path);
      try {
        await StudyService.create(db);
        const row = db
          .query(
            "SELECT stage,lapses,reps,stability,difficulty,last_review_at,due_at,state FROM review_cards WHERE node_id='c'",
          )
          .get();
        assert.equal(row.stage, 0);
        assert.equal(row.lapses, 0);
        assert.equal(row.reps, 0);
        assert.equal(row.stability, 0);
        assert.equal(row.difficulty, 0);
        assert.equal(row.last_review_at, null);
        assert.equal(row.due_at, resetDue);
        assert.equal(JSON.parse(row.state).state, 0);
        assert.equal(JSON.parse(row.state).lastReviewAt, null);
        assert.equal(db.query("SELECT count(*) n FROM hist.review_log WHERE node_id='c'").get().n, 1);
      } finally {
        db.close();
      }
    }
  }
});

test('安卓清除单卡算法数据后回传，清空该卡评价历史与状态标签且不影响其他卡', async t => {
  const { pack, load, root } = await fixture(t);
  const keepDue = now + 2 * 86400000;
  const file = await pack((s, g) => {
    const c = s.cards[2];
    Object.assign(c, {
      stage: 0,
      lapses: 0,
      dueAt: now,
      buriedUntil: 0,
      state: {},
      tags: ['中文'],
      readingReps: 0,
      readingIntervalMs: 0,
      readingOrigin: origin,
    });
    const keepState = reviewedClozeState('c2', keepDue);
    s.cards.push({
      ...card('c2', 'cloze'),
      deckId,
      enabled: true,
      readingEnabled: false,
      stage: 2,
      dueAt: keepDue,
      algorithmVersion: v6,
      state: keepState,
    });
    g.push({
      id: 'rev-c2',
      kind: 'fsrs',
      nodeId: 'c2',
      reviewedAt: now,
      rating: 3,
      algorithmVersion: v6,
      beforeState: '{}',
      afterState: JSON.stringify(keepState),
      details: '{}',
      undoneAt: null,
    });
    s.logs.push({ eventId: 'rev-c2', nodeId: 'c2', reviewedAt: now, rating: 3, undoneAt: null });
  });
  const { created } = await load(file);
  const lib = join(created.path, 'library');
  const copy = await load(await writeBackupPackage(lib, '清除算法', root, () => {}));
  for (const path of [lib, join(copy.created.path, 'library')]) {
    const db = new Repository(path);
    try {
      await StudyService.create(db);
      const row = db.query("SELECT stage,lapses,reps,last_review_at FROM review_cards WHERE node_id='c'").get();
      assert.equal(row.stage, 0);
      assert.equal(row.lapses, 0);
      assert.equal(row.reps, 0);
      assert.equal(row.last_review_at, null);
      assert.equal(db.query("SELECT count(*) n FROM hist.review_log WHERE node_id='c'").get().n, 0);
      const tags = db
        .query("SELECT tag FROM node_tags WHERE node_id='c'")
        .all()
        .map(r => r.tag);
      assert.deepEqual(tags, ['中文']);
      assert.equal(db.query("SELECT count(*) n FROM hist.review_log WHERE node_id='c2'").get().n, 1);
    } finally {
      db.close();
    }
  }
});

test('安卓难记标签/暂停与关闭联动搁置设置回传桌面，保留标签、队列与搁置开关', async t => {
  const { pack, load, root } = await fixture(t);
  const due = now + 86400000;
  const file = await pack((s, g) => {
    Object.assign(s.settings, {
      buryNew: false,
      buryReview: false,
      buryLearning: false,
      leechThreshold: 4,
      leechAction: 'suspend',
    });
    const tagState = reviewedClozeState('c', due, { lapses: 4 });
    Object.assign(s.cards[2], {
      enabled: true,
      readingEnabled: false,
      stage: 2,
      lapses: 4,
      dueAt: due,
      algorithmVersion: v6,
      state: tagState,
      tags: ['leech'],
    });
    const suspendState = reviewedClozeState('s2', due, { lapses: 4 });
    s.cards.push({
      ...card('s2', 'cloze'),
      deckId,
      enabled: false,
      readingEnabled: true,
      readingOrigin: { ...origin, paused: true },
      stage: 2,
      lapses: 4,
      dueAt: due,
      algorithmVersion: v6,
      state: suspendState,
      tags: ['leech'],
    });
    for (const [id, st] of [
      ['c', tagState],
      ['s2', suspendState],
    ]) {
      g.push({
        id: 'rev-' + id,
        kind: 'fsrs',
        nodeId: id,
        reviewedAt: now,
        rating: 1,
        algorithmVersion: v6,
        beforeState: '{}',
        afterState: JSON.stringify(st),
        details: '{}',
        undoneAt: null,
      });
      s.logs.push({ eventId: 'rev-' + id, nodeId: id, reviewedAt: now, rating: 1, undoneAt: null });
    }
  });
  const { created } = await load(file);
  const lib = join(created.path, 'library');
  const copy = await load(await writeBackupPackage(lib, '难记与搁置', root, () => {}));
  for (const path of [lib, join(copy.created.path, 'library')]) {
    const db = new Repository(path);
    try {
      const service = await StudyService.create(db);
      const settings = db.getSetting('studySettings');
      assert.equal(settings.buryNew, false);
      assert.equal(settings.buryReview, false);
      assert.equal(settings.buryLearning, false);
      assert.equal(settings.leechThreshold, 4);
      assert.equal(settings.leechAction, 'suspend');

      const cState = service.nodeState('c');
      assert.equal(cState.reviewEnabled, true);
      assert.equal(cState.pushEnabled, false);
      assert.deepEqual(
        db
          .query("SELECT tag FROM node_tags WHERE node_id='c'")
          .all()
          .map(r => r.tag),
        ['leech'],
      );

      const s2State = service.nodeState('s2');
      assert.equal(s2State.reviewEnabled, false);
      assert.equal(s2State.pushEnabled, true);
      assert.equal(db.getSetting('todoOrigin:s2').paused, true);
      assert.deepEqual(
        db
          .query("SELECT tag FROM node_tags WHERE node_id='s2'")
          .all()
          .map(r => r.tag),
        ['leech'],
      );
    } finally {
      db.close();
    }
  }
});

test('安卓复习改期与重置校验仍拒绝篡改记忆参数、改型卡改期和孤立评价记录', async t => {
  const { pack, load, state } = await fixture(t);
  await load(await pack());
  const registry = readLibraryRegistry(state);
  const origDue = now + 3 * 86400000;
  const newDue = now + 9 * 86400000;

  function seedReviewed(s, g) {
    const c = s.cards[2];
    const st = reviewedClozeState('c', origDue);
    Object.assign(c, { stage: 2, lapses: 0, dueAt: origDue, algorithmVersion: v6, state: { ...st } });
    g.push({
      id: 'rev-1',
      kind: 'fsrs',
      nodeId: 'c',
      reviewedAt: now,
      rating: 3,
      algorithmVersion: v6,
      beforeState: '{}',
      afterState: JSON.stringify(st),
      details: '{}',
      undoneAt: null,
    });
    s.logs.push({ eventId: 'rev-1', nodeId: 'c', reviewedAt: now, rating: 3, undoneAt: null });
  }

  for (const edit of [
    s => {
      s.cards[2].state.stability = 99;
    },
    s => {
      s.cards[2].state.reps = 99;
    },
    s => {
      s.cards[2].lapses = 1;
      s.cards[2].state.lapses = 1;
    },
    s => {
      s.cards[2].state.difficulty = 9;
    },
    s => {
      s.cards[2].state.tampered = 1;
    },
    s => {
      s.cards[2].dueAt = newDue;
      s.cards[2].state.dueAt = new Date(newDue).toISOString();
      s.cards[2].state.finalIntervalDays = -1;
    },
    s => {
      s.cards[2].dueAt = newDue;
      s.cards[2].state.dueAt = new Date(newDue).toISOString();
      s.cards[2].state.dayLearning = 1;
    },
    // 孤立 reviews.json 记录（snapshot.logs 已清除，旧 clearCardAlgorithm 缺陷）
    s => {
      s.logs = [];
      s.cards[2].stage = 0;
      s.cards[2].lapses = 0;
      s.cards[2].state = {};
    },
  ]) {
    await assert.rejects(
      load(
        await pack((s, g) => {
          seedReviewed(s, g);
          edit(s, g);
        }),
      ),
      /未导入/,
    );
  }

  // 改型非检测卡带历史时，即便只改 dueAt 仍必须拒绝
  await assert.rejects(
    load(
      await pack((s, g) => {
        seedReviewed(s, g);
        Object.assign(s.cards[2], {
          kind: 'topic',
          answer: '',
          enabled: false,
          retentionSource: 'convertedReview',
          tags: ['hold'],
          dueAt: newDue,
          state: { ...s.cards[2].state, dueAt: new Date(newDue).toISOString(), finalIntervalDays: 9 },
        });
      }),
    ),
    /未导入/,
  );

  assert.deepEqual(readLibraryRegistry(state), registry);
});

test('安卓 FSRS-6 改参重排更新算法间隔派生字段后可独立导入，非法派生字段拒绝', async t => {
  const { pack, load, root } = await fixture(t);
  const oldDue = now + 4 * 86400000;
  const newDue = now + 10 * 86400000;
  const before = reviewedClozeState('c', oldDue, {
    stability: 4.5,
    difficulty: 5.1,
    scheduledDays: 4,
    finalIntervalDays: 4,
    algorithmIntervalDays: 4.1,
    algorithmRoundedDays: 4,
    algorithmDueAt: new Date(oldDue).toISOString(),
  });
  const seed = (s, g) => {
    Object.assign(s.cards[2], {
      stage: 2,
      dueAt: oldDue,
      algorithmVersion: v6,
      state: { ...before },
    });
    g.push({
      id: 'ev-resched-1',
      kind: 'fsrs',
      nodeId: 'c',
      reviewedAt: now,
      rating: 3,
      algorithmVersion: v6,
      beforeState: '{}',
      afterState: JSON.stringify(before),
      details: JSON.stringify({ durationMs: 2500 }),
      undoneAt: null,
    });
    s.logs.push({ eventId: 'ev-resched-1', nodeId: 'c', reviewedAt: now, rating: 3, undoneAt: null });
  };

  const valid = await pack((s, g) => {
    seed(s, g);
    s.cards[2].dueAt = newDue;
    s.cards[2].state = {
      ...before,
      dueAt: new Date(newDue).toISOString(),
      finalIntervalDays: 10,
      algorithmIntervalDays: 9.8,
      algorithmRoundedDays: 10,
      algorithmDueAt: new Date(newDue).toISOString(),
    };
  });
  const { created } = await load(valid);
  const lib = join(created.path, 'library');
  const copy = await load(await writeBackupPackage(lib, '重排库', root, () => {}));
  for (const path of [lib, join(copy.created.path, 'library')]) {
    const db = new Repository(path);
    try {
      const row = db.query("SELECT stage, due_at, state, stability FROM review_cards WHERE node_id='c'").get();
      assert.equal(row.stage, 2);
      assert.equal(row.due_at, newDue);
      assert.equal(row.stability, 4.5);
      const st = JSON.parse(row.state);
      assert.equal(st.algorithmRoundedDays, 10);
      assert.equal(st.algorithmDueAt, new Date(newDue).toISOString());
      assert.equal(st.finalIntervalDays, 10);
    } finally {
      db.close();
    }
  }

  for (const badPatch of [
    { algorithmIntervalDays: -1 },
    { algorithmRoundedDays: 0 },
    { algorithmDueAt: 'not-a-date' },
    { algorithmDueAt: newDue },
  ]) {
    const invalid = await pack((s, g) => {
      seed(s, g);
      s.cards[2].dueAt = newDue;
      s.cards[2].state = { ...before, dueAt: new Date(newDue).toISOString(), ...badPatch };
    });
    await assert.rejects(load(invalid), /未导入/);
  }
});

test('安卓旧库还原数字牌组、回收站时间、Anki 历史和阅读原始状态，拒绝缺少撤销明细', async t => {
  const { pack, load } = await fixture(t);
  const iso = new Date(now).toISOString(), eventId = 'anki:' + '1'.repeat(64);
  const seed = (s,g) => {
    s.deckSettings['8101763652690066'] = { desiredRetention: 0.79, fsrsVersion: 'FSRS-6' };
    for (const c of s.cards) c.readingOrigin = null;
    s.offlineTrash = [{ ...card('t1', 'topic'), trashAt: now, createdAt: iso, contentUpdatedAt: iso }];
    delete s.offlineTrash[0].state;
    s.logs.push({ eventId, nodeId:'c', rating:3, reviewedAt:now, undoneAt:null });
    g.push({ kind:'fsrs', id:eventId, nodeId:'c', reviewedAt:now, rating:3, algorithmVersion:'anki:historical',
      beforeState:'null', afterState:'null', details:JSON.stringify({anki:{id:now,ease:3}}), undoneAt:null });
    s.readingLogs = [{eventId:'read1',nodeId:'a',reviewedAt:now,action:'read',undoneAt:null,
      beforeState:JSON.stringify({node_id:'a',reps:0}),afterState:JSON.stringify({node_id:'a',last_read_at:now,reps:1})}];
  };
  const {created}=await load(await pack(seed));
  const db=new Repository(join(created.path,'library'));
  try {
    assert.ok(db.query("SELECT 1 FROM deck_settings WHERE folder_id='8101763652690066'").get());
    assert.equal(db.query("SELECT updated_at FROM nodes WHERE id='t1'").get().updated_at,iso);
    assert.ok(db.query("SELECT 1 FROM hist.review_log WHERE algorithm_version='anki:historical'").get());
    assert.equal(JSON.parse(db.query("SELECT after_state FROM hist.reading_log WHERE event_id='read1'").get().after_state).reps,1);
  } finally {db.close();}
  await assert.rejects(load(await pack((s,g)=>{seed(s,g);s.logs.push({eventId:'lost',nodeId:'c',reviewedAt:now,undoneAt:now+1,rating:3});})));
});

test('安卓回传较早记忆状态必须同时有匹配评价和后续撤销前态',async t=>{
  const {pack,load}=await fixture(t);
  function seed(s,g){
    const old=reviewedClozeState('c',now+60000);
    Object.assign(s.cards[2],{stage:2,dueAt:now+60000,state:old,algorithmVersion:v6});
    for(let i=0;i<3;i++){
      const log={eventId:'step-'+i,nodeId:'c',rating:3,reviewedAt:now+i,undoneAt:i===2?now+3:null};
      s.logs.push(log);
      g.push({...log,id:log.eventId,kind:'fsrs',algorithmVersion:v6,details:'{}',beforeState:JSON.stringify(i?old:{}),
        afterState:JSON.stringify({...old,reps:2+i,lastReviewAt:new Date(now+i).toISOString()})});
    }
  }
  const {created}=await load(await pack(seed));
  const db=new Repository(join(created.path,'library'));
  try {assert.equal(db.query("SELECT reps FROM review_cards WHERE node_id='c'").get().reps,2);}
  finally {db.close();}
  await assert.rejects(load(await pack((s,g)=>{seed(s,g);g[2].beforeState='{}';})));
  await assert.rejects(load(await pack((s,g)=>{seed(s,g);s.cards[2].state.stability++;})));
});
