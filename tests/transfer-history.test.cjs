/** 核对选卡导出、跨库合并与移除时体系、关系和学习事实的一致性。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} = require('node:fs');
const {tmpdir} = require('node:os');
const {basename, dirname, join} = require('node:path');
const {
  Repository, StudyService, collectSyncOps, syncOpWindow, applySyncOps,
  exportLibraryPackage, extractLibraryPackage, exportSelectedCardsToDirectory: stage,
  mergeLibraryIntoRepository: merge, removeExportedNodes: remove,
} = require('../dist/storage-test.cjs');

const conflict = /原卡片未删除|original cards were not removed|No originals were removed/i;
const row = (db,sql,...bind) => db.query(sql).get(...bind);
const count = (db,table,...bind) => row(db,'SELECT count(*) AS n FROM '+table,...bind).n;

// 旧库允许改名默认体系文件夹；迁移用例直接写入旧数据模拟历史库，当前界面与仓储已禁止改名。
const legacySystemDefaultTitle=(db,title)=>db.query("UPDATE system_folders SET title=?,updated_at=? WHERE id='system-folder:default'").run(title,Date.now());
function fixture(t) {
  const temp=realpathSync(tmpdir()),root=mkdtempSync(join(temp,'kn-learning-transfer-'));
  const repos=[];
  const open=(name)=>{
    const db=new Repository(join(root,name),join(root,name+'-trash'));
    repos.push(db);
    return db;
  };
  const db=open('source');
  const folder=db.create({kind:'folder',title:'目录'}).node.id;
  const add=(title,kind='material')=>db.create({kind,title,parentId:folder,content:'正文',answer:kind==='cloze'?'答案':''}).node.id;
  t.after(()=>{
    for(const r of repos) if(r.db.isOpen)r.close();
    const clean=realpathSync(root);
    assert.equal(dirname(clean),temp);
    assert.ok(basename(clean).startsWith('kn-learning-transfer-'));
    rmSync(clean,{recursive:true,force:true,maxRetries:4});
  });
  return {db,folder,root,open,add,stageDir:join(root,'stage')};
}

function verify(db) {
  for(const schema of ['main','hist']) {
    assert.deepEqual(db.query('PRAGMA '+schema+'.foreign_key_check').all(),[]);
    assert.equal(row(db,'PRAGMA '+schema+'.integrity_check(1)').integrity_check,'ok');
  }
  for(const table of ['reading_log','study_operations','anki_review_log','review_log','review_log_node_rollup'])
    assert.equal(count(db,'hist.'+table+' h WHERE h.node_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM nodes WHERE id=h.node_id)'),0,table);
  assert.equal(count(db,'system_cards s LEFT JOIN system_cards p ON p.node_id=s.parent_card_id WHERE s.parent_card_id IS NOT NULL AND (p.node_id IS NULL OR p.folder_id<>s.folder_id)'),0);
  assert.equal(count(db,'system_cards s LEFT JOIN system_folders f ON f.id=s.folder_id WHERE f.id IS NULL OR f.deleted_at IS NOT NULL'),0);
  assert.equal(count(db,'hist.anki_review_log l LEFT JOIN anki_sources a USING(source_key) WHERE a.source_key IS NULL'),0);
}

const finish=(db,report)=>remove(db,report.exportedCardIds,report.removableFolderIds,report.move);
const nodeIds=db=>new Set(db.query('SELECT id FROM nodes').all().map(r=>r.id));
const freshCard=(db,before,title)=>{
  const rows=db.query("SELECT id FROM nodes WHERE deleted_at IS NULL AND kind<>'folder' AND title=?").all(title).filter(r=>!before.has(r.id));
  assert.equal(rows.length,1,title);
  return rows[0].id;
};
const pathOf=(db,id)=>db.zones.path('system',id).map(n=>n.title);
const ops=db=>collectSyncOps(db,syncOpWindow(db,0,5000,true).ids);

function hierarchy(f) {
  const {db,add}=f;
  const a=add('甲'),b=add('乙'),left=add('留'),c=add('丙','cloze'),d=add('丁','cloze');
  const parent=db.zones.createContainer('system','科学');
  const leaf=db.zones.createContainer('system','化学',parent);
  const other=db.zones.createContainer('system','未选分类');
  db.zones.moveCards('system',[a],leaf);
  db.zones.moveCards('system',[b,left],a);
  const anchor=JSON.stringify({highlight:'prerequisite',quote:'正文',prefix:'',suffix:'',start:0});
  db.query("INSERT INTO card_dependency_overrides(prerequisite_id,dependent_id,mode,origin,dependent_anchor,prerequisite_anchor) VALUES(?,?,'require','manual',?,?)").run(c,d,anchor,anchor);
  db.query("INSERT INTO card_dependency_overrides(prerequisite_id,dependent_id,mode,origin) VALUES(?,?,'ignore','tree')").run(d,c);
  const rel=db.query("INSERT INTO card_relations(parent_id,child_id,kind,source_id,anchor,related_role) VALUES(?,?,?,?,?,?)");
  for(const [i,j] of [[a,b],[a,c],[a,d],[b,c],[b,d],[c,d],[a,left]]) rel.run(...[i,j].sort(),'sibling',null,null,null);
  const [p,ch]=[a,b].sort();
  rel.run(p,ch,'related',a,JSON.stringify({highlight:'related',quote:'正文',prefix:'',suffix:''}),p===a?'parent':'child');
  rel.run(c,d,'memory',null,null,null);
  return {a,b,c,d,left,parent,leaf,other,anchor,ids:[a,b,c,d]};
}

test('保留包只带所选体系及祖先，合并后双向先修、同级边和高亮来源对应正确',async t=>{
  const f=fixture(t), {db,stageDir,open,root}=f;
  const {a,b,c,d,ids,anchor}=hierarchy(f);
  const report=stage(db,[...ids,b],stageDir,null);
  assert.equal(report.cards,4);
  const pkg=join(root,'roundtrip.kn');
  await exportLibraryPackage(stageDir,'课程',pkg);
  const ext=await extractLibraryPackage(pkg);
  try{
    const exported=new Repository(ext.libraryDir);
    try{
      assert.deepEqual(pathOf(exported,b),['科学','化学','甲','乙']);
      assert.equal(count(exported,"system_folders WHERE title='未选分类'"),0);
      assert.equal(count(exported,'system_cards'),2);
      assert.equal(count(exported,"card_relations WHERE kind='sibling'"),6);
      assert.equal(count(exported,'card_dependency_overrides'),2);
      assert.equal(row(exported,'SELECT dependent_anchor FROM card_dependency_overrides WHERE prerequisite_id=?',c).dependent_anchor,anchor);
      assert.ok(exported.getNode(d));
      verify(exported);
    }finally{exported.close()}
    const target=open('target');
    for(const folderTitle of ['(课程)','(课程)(2)']) {
      const before=nodeIds(target);
      const result=merge(target,ext.libraryDir,'课程');
      assert.equal(result.folderTitle,folderTitle);
      assert.equal(result.cards,4);
      const [x,y,u,v]=['甲','乙','丙','丁'].map(n=>freshCard(target,before,n));
      assert.notEqual(x,a);
      assert.deepEqual(pathOf(target,y),['科学','化学','甲','乙']);
      const rel=row(target,"SELECT * FROM card_relations WHERE kind='related' AND source_id=?",x);
      assert.equal(rel.related_role,rel.parent_id===x?'parent':'child');
      assert.equal(JSON.parse(rel.anchor).quote,'正文');
      assert.equal(count(target,"card_relations WHERE kind='memory' AND parent_id=? AND child_id=?",u,v),1);
      assert.equal(count(target,"card_relations WHERE kind='sibling' AND parent_id IN (SELECT value FROM json_each(?))",JSON.stringify([x,y,u,v])),6);
      const dep=row(target,'SELECT * FROM card_dependency_overrides WHERE prerequisite_id=? AND dependent_id=?',u,v);
      assert.deepEqual([dep.mode,dep.origin,dep.dependent_anchor,dep.prerequisite_anchor],['require','manual',anchor,anchor]);
      assert.equal(count(target,"card_dependency_overrides WHERE prerequisite_id=? AND dependent_id=? AND mode='ignore' AND origin='tree'",v,u),1);
      for(const [scope,a,b] of [['system_card_parent',y,x],['system_card',x,'__membership__'],['prerequisite',v,u],['relation',u,v]])
        assert.ok(count(target,"memory_events WHERE scope=? AND a_id=? AND b_id=? AND state='on'",scope,a,b));
      verify(target);
    }
    assert.equal(count(target,'system_folders WHERE title=?','科学'),2);
    assert.equal(count(target,"memory_events WHERE scope='system_folder' AND state='on'"),4);
  }finally{await ext.cleanup()}
  assert.deepEqual(pathOf(db,b),['科学','化学','甲','乙']);
});

test('单选体系子卡不带出未选父卡；移除父卡保留未选子卡的分类并登记断边',t=>{
  const f=fixture(t),{db,open,stageDir,root}=f;
  const {a,b,left}=hierarchy(f);
  stage(db,[b],stageDir);
  assert.deepEqual(pathOf(open('stage'),b),['科学','化学','乙']);
  const r=stage(db,[a],join(root,'move'));
  assert.equal(finish(db,r).removed,1);
  for(const id of [b,left]) {
    assert.deepEqual(pathOf(db,id),['科学','化学',db.getNode(id).title]);
    assert.equal(count(db,"memory_events WHERE scope='system_card_parent' AND a_id=? AND b_id=? AND state='off'",id,a),1);
  }
  assert.ok(count(db,"memory_events WHERE scope='relation' AND state='off'")>=3);
  verify(db);
});

for(const fault of ['container cycle','missing container','card cycle','wrong parent folder'])test('体系异常整笔拒绝：'+fault,t=>{
  const f=fixture(t),{db,stageDir,open}=f;
  const {a,b,parent,leaf,other}=hierarchy(f);
  if(fault==='container cycle')db.query('UPDATE system_folders SET parent_id=? WHERE id=?').run(leaf,parent);
  if(fault==='missing container')db.query("UPDATE system_cards SET folder_id='system-folder:missing' WHERE node_id=?").run(a);
  if(fault==='card cycle')db.query('UPDATE system_cards SET parent_card_id=? WHERE node_id=?').run(b,a);
  if(fault==='wrong parent folder')db.query('UPDATE system_cards SET folder_id=? WHERE node_id=?').run(other,b);
  assert.throws(()=>stage(db,[a,b],stageDir));
  const target=open('target');
  assert.throws(()=>merge(target,db.dataDir,'异常'));
  assert.equal(count(target,"nodes WHERE kind<>'folder'"),0);
  assert.ok(db.getNode(a)&&db.getNode(b));
});

async function read(f,id,action='dismiss'){
  const service=await StudyService.create(f.db);
  const s=service.start(f.folder,'reading');
  const item=service.focus(id,'reading').item;
  service.grade({sessionId:s.sessionId,token:item.token,revision:item.revision,action,position:33});
  service.stop('reading');
  return {event:item.token,session:s.sessionId,service};
}

function link(db,id,key='anki:sample',tag='源') {
  const raw=JSON.stringify({id:'120',cid:'55',memo:key,tag});
  db.query('INSERT INTO anki_sources VALUES(?,?,?)').run(key,20,JSON.stringify({report:{sourceKey:key},tag}));
  db.query("INSERT INTO external_links VALUES(?,?,'card:55',?)").run(id,key,JSON.stringify({noteId:'99',cardId:'55',tag}));
  db.query("INSERT INTO hist.anki_review_log VALUES(?,'120','55',?,120,?)").run(key,id,raw);
  db.query("INSERT INTO hist.review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details) VALUES('anki:history',?,120,2,'anki:historical','null','null',?)").run(id,JSON.stringify({sourceKey:key,anki:JSON.parse(raw)}));
  db.query('UPDATE nodes SET metadata=? WHERE id=?').run(JSON.stringify({anki:{sourceKey:key,cardId:'55'},opaque:{sourceKey:key}}),id);
  return raw;
}

test('外链与 Anki 源冲突时分开映射，原始评语和第三方标识不改，重复合入不互相覆盖',t=>{
  const f=fixture(t),{db,open,add,stageDir}=f;
  const id=add('导入卡','cloze'),other=add('不带出','cloze');
  const raw=link(db,id);
  db.query("INSERT INTO hist.anki_review_log VALUES('anki:sample','121','56',?,121,'{}')").run(other);
  db.query("INSERT INTO hist.anki_review_log VALUES('anki:sample','122','57',NULL,122,'{}')").run();
  db.query("INSERT INTO external_links VALUES(?,'vendor','item:1','opaque')").run(id);
  stage(db,[id,id],stageDir);
  const exported=open('stage'),target=open('target');
  assert.equal(count(exported,'hist.anki_review_log'),1);
  assert.equal(count(exported,'anki_sources'),1);
  const prior=target.create({kind:'cloze',parentId:target.ensureDefaultFolder(),title:'原有'}).node.id;
  link(target,prior,'anki:sample','旧');
  target.query("INSERT INTO external_links VALUES(?,'vendor','item:1','old')").run(prior);
  const systems=new Set(['anki:sample']);
  const vendors=new Set(['vendor']);
  for(let batch=0;batch<2;batch++){
    const before=nodeIds(target);
    merge(target,stageDir,'导入');
    const mapped=freshCard(target,before,'导入卡');
    const entry=row(target,"SELECT * FROM external_links WHERE node_id=? AND external_id='card:55'",mapped);
    assert.ok(entry&&!systems.has(entry.system));
    systems.add(entry.system);
    assert.equal(JSON.parse(entry.details).cardId,'55');
    const vendor=row(target,"SELECT * FROM external_links WHERE node_id=? AND external_id='item:1'",mapped);
    assert.ok(vendor&&!vendors.has(vendor.system));
    vendors.add(vendor.system);
    assert.equal(vendor.details,'opaque');
    const history=row(target,'SELECT * FROM hist.anki_review_log WHERE node_id=?',mapped);
    assert.deepEqual([history.source_key,history.review_id,history.card_id,history.raw],[entry.system,'120','55',raw]);
    const details=JSON.parse(row(target,'SELECT details FROM hist.review_log WHERE node_id=?',mapped).details);
    assert.equal(details.sourceKey,entry.system);
    assert.deepEqual(details.anki,JSON.parse(raw));
    const metadata=JSON.parse(row(target,'SELECT metadata FROM nodes WHERE id=?',mapped).metadata);
    assert.equal(metadata.anki.sourceKey,entry.system);
    assert.equal(metadata.opaque.sourceKey,'anki:sample');
    assert.equal(JSON.parse(row(target,'SELECT details FROM anki_sources WHERE source_key=?',entry.system).details).report.sourceKey,entry.system);
    verify(target);
  }
  assert.equal(count(target,"external_links WHERE node_id=? AND system='vendor' AND details='old'",prior),1);
  assert.equal(count(target,'hist.anki_review_log'),3);
  assert.equal(JSON.parse(row(target,"SELECT details FROM anki_sources WHERE source_key='anki:sample'").details).tag,'旧');
});

test('整库合入已有同名来源时，外链、历史与来源保持一一对应',t=>{
  const f=fixture(t),{db,open,add}=f;
  const id=add('独立导入卡','cloze'),target=open('target');
  const original=target.create({kind:'cloze',parentId:target.ensureDefaultFolder(),title:'已有'}).node.id;
  link(db,id);link(target,original,'anki:sample','旧');
  const before=nodeIds(target);
  merge(target,db.dataDir,'冲突来源');
  const mapped=freshCard(target,before,'独立导入卡');
  const details=JSON.parse(row(target,'SELECT details FROM hist.review_log WHERE node_id=?',mapped).details);
  assert.notEqual(details.sourceKey,'anki:sample');
  assert.equal(count(target,'external_links WHERE node_id=? AND system=?',mapped,details.sourceKey),1);
  assert.equal(count(target,'hist.anki_review_log WHERE node_id=? AND source_key=?',mapped,details.sourceKey),1);
  assert.equal(count(target,"external_links WHERE node_id=? AND system='anki:sample'",original),1);
});

test('阅读和学习快照在两次合入后各自可撤销，保留位置、零值及未知嵌套内容',async t=>{
  const f=fixture(t),{db,open,add,stageDir}=f;
  const id=add('阅读','topic'),outside=add('未选','topic');
  const {event}=await read(f,id);
  const prior=row(db,'SELECT * FROM hist.reading_log WHERE node_id=?',id);
  const original=row(db,'SELECT * FROM reading_state WHERE node_id=?',id);
  const snapshot=JSON.parse(row(db,'SELECT before_state FROM hist.study_operations WHERE event_id=?',event).before_state);
  snapshot.extension={node_id:id,folder_id:f.folder};
  db.query('UPDATE hist.study_operations SET before_state=? WHERE event_id=?').run(JSON.stringify(snapshot),event);
  db.query("INSERT INTO hist.reading_log VALUES('read:other',?,123,'read','{}','{}',NULL)").run(outside);
  const r=stage(db,[id,id],stageDir);
  const exported=open('stage'),target=open('target');
  assert.deepEqual(row(exported,'SELECT * FROM hist.reading_log'),prior);
  assert.deepEqual(row(exported,'SELECT * FROM reading_state'),original);
  assert.equal(count(exported,'hist.reading_log'),1);
  assert.equal(count(exported,'hist.study_operations'),1);
  assert.deepEqual(ops(exported).filter(o=>o.kind==='reading'),ops(db).filter(o=>o.kind==='reading'));
  const priorId=target.create({kind:'topic',title:'同 ID 原记录',parentId:target.ensureDefaultFolder()}).node.id;
  target.query("INSERT INTO hist.reading_log VALUES(?,?,123,'read','{}','{}',NULL)").run(event,priorId);
  target.sync.appendSyncOp('reading',event);
  const seen=new Set([event]);
  for(let batch=0;batch<2;batch++) {
    const before=nodeIds(target);
    merge(target,stageDir,'阅读');
    const next=freshCard(target,before,'阅读'),mapped=target.getNode(next);
    const state=row(target,'SELECT * FROM reading_state WHERE node_id=?',next);
    assert.equal(state.interval_ms,0);
    assert.equal(state.last_read_at,original.last_read_at);
    assert.equal(state.reading_position,33);
    const log=row(target,'SELECT * FROM hist.reading_log WHERE node_id=?',next);
    const op=row(target,'SELECT * FROM hist.study_operations WHERE node_id=?',next);
    assert.equal(op.event_id,log.event_id);
    assert.ok(!seen.has(op.event_id));
    seen.add(op.event_id);
    for(const json of [op.before_state,op.after_state,log.before_state,log.after_state]){
      const parsed=JSON.parse(json);
      assert.equal(parsed.node_id,next);
      assert.equal(parsed.folder_id,mapped.folderId);
      if(parsed._push)assert.equal(parsed._push.node_id,next);
    }
    assert.deepEqual(JSON.parse(op.before_state).extension,snapshot.extension);
    assert.equal(count(target,"sync_op_stream WHERE event_id=? AND kind='reading'",op.event_id),1);
    const service=await StudyService.create(target);
    service.undo(op.event_id);
    assert.ok(row(target,'SELECT undone_at FROM hist.reading_log WHERE event_id=?',op.event_id).undone_at);
    assert.equal(row(target,'SELECT last_read_at FROM reading_state WHERE node_id=?',next).last_read_at,null);
    assert.equal(row(target,'SELECT undone_at FROM hist.reading_log WHERE event_id=?',event).undone_at,null);
    verify(target);
  }
  assert.equal(finish(db,r).removed,1);
  assert.equal(count(db,'hist.reading_log WHERE node_id=?',outside),1);
  assert.equal(count(db,'hist.study_operations WHERE node_id=?',id),0);
  assert.equal(count(db,'sync_op_stream WHERE event_id=?',event),0);
  verify(db);
});

test('已撤销阅读的排程快照仍指向同一合并事件；真实启用、评分、撤销顺序和状态一致',async t=>{
  const f=fixture(t), {db,open,add,stageDir}=f;
  const id=add('撤销阅读','topic'),card=add('待评','cloze');
  const {service,event}=await read(f,id,'read');
  service.undo(event);
  service.setEnabled(card,true);
  const review=service.start(f.folder,'cards');
  assert.equal(review.item.id,card);
  service.grade({sessionId:review.sessionId,token:review.item.token,revision:review.item.revision,rating:3});
  service.undo(review.item.token);
  stage(db,[id,card],stageDir);
  const target=open('target'),before=nodeIds(target);
  merge(target,stageDir,'撤销');
  const stream=ops(target);
  for(const [kind,table,title] of [['fsrs','review_log','待评'],['reading','reading_log','撤销阅读']]){
    const mapped=freshCard(target,before,title);
    const sync=stream.filter(o=>o.nodeId===mapped);
    const log=row(target,'SELECT * FROM hist.'+table+' WHERE node_id=?',mapped);
    assert.ok(log.undone_at);
    const op=row(target,'SELECT * FROM hist.study_operations WHERE event_id=?',log.event_id);
    assert.equal(op.kind,kind);
    assert.equal(op.undone_at,log.undone_at);
    if(kind==='fsrs'){
      const parsed=JSON.parse(op.after_state);
      assert.equal(JSON.parse(parsed.state).cardId,mapped);
      assert.equal(parsed.review_deck_id,row(target,'SELECT review_deck_id FROM review_cards WHERE node_id=?',mapped).review_deck_id);
      assert.equal(sync[0].kind,'schedule');
      assert.equal(JSON.parse(sync[0].details).action,'queue');
    }
    const undo=sync.find(o=>o.kind==='schedule'&&JSON.parse(o.details).action==='undo');
    assert.match(undo.id,/^schedule:/);
    assert.equal(JSON.parse(undo.details).target.id,log.event_id);
    assert.ok(sync.indexOf(undo)>sync.findIndex(o=>o.kind===kind));
    assert.equal(count(target,"sync_op_stream WHERE kind='study' AND event_id=?",undo.id),1);
  }
  assert.equal(count(target,'hist.study_operations'),count(db,'hist.study_operations'));
  verify(target);
});

for(const edit of ['ancestor','anki','unrelated'])test('移除凭据复查分类祖先及来源，不误伤无关更新：'+edit,async t=>{
  const f=fixture(t),{db,stageDir}=f;
  const {a,c,other,parent}=hierarchy(f);
  link(db,c);
  const r=stage(db,[a,c],stageDir);
  if(edit==='anki')db.query("UPDATE anki_sources SET imported_at=999").run();
  else db.query("UPDATE system_folders SET title='修改' WHERE id=?").run(edit==='ancestor'?parent:other);
  if(edit==='unrelated')assert.equal(finish(db,r).removed,2);
  else{
    assert.throws(()=>finish(db,r),conflict);
    assert.ok(db.getNode(a)&&db.getNode(c));
    assert.equal(count(db,'hist.anki_review_log'),1);
  }
  verify(db);
});

test('源库清理失败完整回滚，重试移除后保留未选父子卡、未关联原始历史和共用附件',async t=>{
  const f=fixture(t),{db,stageDir,open}=f;
  const {a,b,c,left,ids}=hierarchy(f);
  const {event}=await read(f,a);
  link(db,c);
  db.query("INSERT INTO hist.anki_review_log VALUES('anki:sample','901','901',NULL,901,'{}')").run();
  const bytes=Buffer.from('attachment-only-inside-embed');
  const hash=createHash('sha256').update(bytes).digest('hex');
  const rel=hash.slice(0,2)+'/'+hash+'.png';
  mkdirSync(dirname(join(db.dataDir,'assets',rel)),{recursive:true});
  writeFileSync(join(db.dataDir,'assets',rel),bytes);
  db.registerAsset({id:hash,relativePath:rel,filename:'shared.png',mime:'image/png',size:bytes.length});
  db.query('UPDATE nodes SET content_objects=? WHERE id=?').run(JSON.stringify([{embed:{assetId:hash}}]),a);
  db.query('INSERT INTO node_assets VALUES(?,?)').run(left,hash);
  const r=stage(db,ids,stageDir);
  const exported=open('stage');
  assert.deepEqual(readFileSync(join(stageDir,'assets',rel)),bytes);
  assert.equal(count(exported,'node_assets WHERE node_id=? AND asset_id=?',a,hash),1);
  const before=count(db,'memory_events');
  db.db.exec("CREATE TEMP TRIGGER stop_cleanup BEFORE DELETE ON nodes BEGIN SELECT RAISE(ABORT,'stop-cleanup'); END");
  assert.throws(()=>finish(db,r),/stop-cleanup/);
  assert.equal(count(db,'memory_events'),before);
  assert.equal(count(db,'hist.reading_log WHERE event_id=?',event),1);
  assert.equal(count(db,'hist.anki_review_log'),2);
  assert.equal(count(db,'hist.study_operations WHERE event_id=?',event),1);
  assert.deepEqual(pathOf(db,b),['科学','化学','甲','乙']);
  assert.deepEqual(pathOf(db,left),['科学','化学','甲','留']);
  db.db.exec('DROP TRIGGER stop_cleanup');
  assert.equal(finish(db,r).removed,4);
  assert.equal(count(db,'hist.reading_log'),0);
  assert.equal(count(db,'hist.anki_review_log'),1);
  assert.equal(count(db,'hist.anki_review_log WHERE node_id IS NULL'),1);
  assert.equal(count(db,'hist.study_operations WHERE event_id=?',event),0);
  assert.equal(count(db,'card_dependency_overrides'),0);
  assert.equal(count(db,"memory_events WHERE scope='prerequisite' AND state='off'"),2);
  assert.equal(count(db,'hist.review_log_node_rollup'),0);
  assert.deepEqual(readFileSync(join(db.dataDir,'assets',rel)),bytes);
  verify(db);verify(exported);
});

test('旧主库内嵌阅读、操作及 Anki 日志可合入，分库缺表则拒绝不完整来源',async t=>{
  const f=fixture(t),{db,root,add,open}=f;
  const id=add('旧主库','topic');
  await read(f,id);link(db,id);
  for(const table of ['reading_log','study_operations','anki_review_log','review_log'])db.db.exec('CREATE TABLE main.'+table+' AS SELECT * FROM hist.'+table);
  db.close();
  const dir=join(root,'legacy');
  mkdirSync(dir);
  copyFileSync(join(root,'source','library.sqlite'),join(dir,'library.sqlite'));
  const target=open('target');
  merge(target,dir,'历史');
  for(const table of ['reading_log','study_operations','anki_review_log','review_log'])assert.equal(count(target,'hist.'+table),1);
  const broken=open('broken');
  broken.db.exec('DROP TABLE hist.study_operations');
  assert.throws(()=>merge(target,broken.dataDir,'缺表'));
  assert.equal(count(target,"nodes WHERE title='(缺表)'"),0);
  verify(target);
});

for (const issue of ['reading+review','wrong operation','NUL operation','NUL source'])test('跨表标识冲突不覆盖、不清理：'+issue,async t=>{
  const f=fixture(t),{db,open,add,stageDir}=f;
  const id=add('读物','topic'),other=add('另题','cloze');
  const {event}=await read(f,id,'read');
  if(issue==='reading+review')
    db.query("INSERT INTO hist.review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state) VALUES(?,?,1,3,'legacy','null','null')").run(event,other);
  if(issue==='wrong operation')db.query('UPDATE hist.study_operations SET node_id=? WHERE event_id=?').run(other,event);
  if(issue==='NUL operation')db.query('UPDATE hist.study_operations SET session_id=? WHERE event_id=?').run('old\0session',event);
  if(issue==='NUL source')db.query("INSERT INTO external_links VALUES(?,?,'1','opaque')").run(id,'anki:test\0legacy');
  const target=open('target');
  const selected=issue==='wrong operation'?[id]:[id,other];
  assert.throws(()=>stage(db,selected,stageDir));
  assert.throws(()=>merge(target,db.dataDir,'冲突'));
  assert.ok(db.getNode(id)&&db.getNode(other));
  assert.equal(count(db,'hist.reading_log'),1);
  assert.equal(count(db,'hist.study_operations'),1);
  assert.equal(count(target,"nodes WHERE kind<>'folder'"),0);
  assert.equal(count(target,'hist.reading_log'),0);
  assert.equal(count(target,'sync_op_stream'),0);
});

test('缺失的 Anki 来源不可借用目标库恰好同名的来源',t=>{
  const f=fixture(t),{db,open,add,stageDir}=f;
  const id=add('原题','cloze'),target=open('target');
  db.query("INSERT INTO hist.anki_review_log VALUES('anki:missing','444','123',?,444,'{}')").run(id);
  target.query("INSERT INTO anki_sources VALUES('anki:missing',1,'{}')").run();
  assert.throws(()=>stage(db,[id],stageDir));
  assert.throws(()=>merge(target,db.dataDir,'缺来源'));
  assert.equal(count(target,'hist.anki_review_log'),0);
  assert.equal(count(target,'anki_sources'),1);
});

test('合入阅读增量在离线同伴上重放一次，再次收到不重复应用',async t=>{
  const f=fixture(t),{db,open,add,stageDir}=f;
  const id=add('原读物','topic');
  await read(f,id,'read');
  stage(db,[id],stageDir);
  const target=open('target'),before=nodeIds(target);
  merge(target,stageDir,'阅读');
  const mapped=freshCard(target,before,'原读物');
  const peer=open('peer'),folder=peer.ensureDefaultFolder();
  peer.writeSyncedNode({...target.getNode(mapped),folderId:folder,parentId:folder},null);
  const service=await StudyService.create(peer);
  service.register(mapped);
  const remote=ops(target).filter(o=>o.kind==='reading');
  assert.equal(remote.length,1);
  assert.equal(applySyncOps(peer,remote).applied,1);
  assert.equal(applySyncOps(peer,remote).skipped,1);
  assert.equal(count(peer,'hist.reading_log WHERE node_id=?',mapped),1);
  assert.deepEqual(ops(peer).filter(o=>o.kind==='reading'),remote);
  verify(peer);
});

test('独立导出包保留重命名的默认体系文件夹，目标库已有名称不被覆盖', t => {
  const {db,add,stageDir,open} = fixture(t);
  const id = add('默认提取卡'), custom = db.zones.createContainer('system','另一个分类');
  const other = add('其他提取卡');
  db.zones.moveCards('system',[other],custom);
  legacySystemDefaultTitle(db,'自定义默认分类');
  stage(db,[id],stageDir,null);
  const exported = open('stage');
  assert.deepEqual(pathOf(exported,id),['自定义默认分类','默认提取卡']);
  assert.equal(count(exported,"system_folders WHERE title='另一个分类'"),0);
  const target = open('target');
  legacySystemDefaultTitle(target,'接收库分类');
  merge(target,stageDir,'资料');
  assert.equal(row(target,"SELECT title FROM system_folders WHERE id='system-folder:default'").title,'接收库分类');
  assert.deepEqual(pathOf(db,id),['自定义默认分类','默认提取卡']);
  verify(exported);
  verify(target);
});

test('默认分类只允许在刚刚创建的独立包中初始化；已有目录、已有资料库或重复目标均不改写',t=>{
  const {db,root,add,open,stageDir} = fixture(t);
  const id = add('新卡'), pinned='system-folder:default';
  legacySystemDefaultTitle(db,'来源名称');
  const occupied = join(root,'occupied');
  mkdirSync(occupied);
  writeFileSync(join(occupied,'proof'),'unchanged');
  assert.throws(()=>stage(db,[id],occupied,null));
  assert.equal(readFileSync(join(occupied,'proof'),'utf8'),'unchanged');
  assert.deepEqual(require('node:fs').readdirSync(occupied),['proof']);
  const existing = open('known');
  const owner = existing.create({kind:'material',title:'保留',parentId:existing.ensureDefaultFolder()}).node.id;
  const original = pathOf(existing,owner);
  assert.throws(()=>stage(db,[id],existing.dataDir,null));
  assert.deepEqual(pathOf(existing,owner),original);
  assert.ok(!existing.getNode(id));
  stage(db,[id],stageDir,null);
  const first = open('stage');
  assert.deepEqual(pathOf(first,id),['来源名称','新卡']);
  legacySystemDefaultTitle(db,'后来名称');
  assert.throws(()=>stage(db,[id],stageDir,null));
  assert.deepEqual(pathOf(first,id),['来源名称','新卡']);
  assert.ok(db.getNode(id));
});
