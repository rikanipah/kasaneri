const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {Repository,StudyService,applySyncOps,collectSyncOps,collectSyncIds,collectMemoryGarbage,isLocalChangeAction}=require('../dist/storage-test.cjs');

const defaults={review:'review-deck:default',system:'system-folder:default'};
const scopes={review:'review_deck',system:'system_folder'};
const memberships={review:'review_deck_card',system:'system_card'};

function pair(t){
  const root=mkdtempSync(join(tmpdir(),'kasaneri-zone-sync-'));
  const a=new Repository(join(root,'a','library'));
  const b=new Repository(join(root,'b','library'));
  t.after(()=>{a.close();b.close();rmSync(root,{recursive:true,force:true});});
  return {a,b};
}

function seed(db){
  const folder=db.create({kind:'folder',title:'目录'}).node;
  const extract=db.create({kind:'material',parentId:folder.id,title:'提取',content:'示例正文'}).node;
  const cloze=db.create({kind:'cloze',parentId:extract.id,title:'检测',content:'检测内容',answer:'答案'}).node;
  return {folder,extract,cloze};
}

const memoryOps=db=>collectSyncOps(db,collectSyncIds(db,true)).filter(op=>op.kind==='memory');
const sync=(a,b)=>applySyncOps(b,memoryOps(a));
const parent=(db,zone,id)=>db.zones.path(zone,id).at(-1)?.parentId;
const folderTree=(db,zone)=>db.zones.listContainers(zone).map(({id,parentId,title,position})=>({id,parentId,title,position}));

function event(id,scope,a,b,state,payload,at){
  return {id:'memory:'+id,kind:'memory',nodeId:a,reviewedAt:at,action:scope,rating:null,algorithmVersion:null,
    beforeState:'{}',afterState:JSON.stringify({scope,a,b,state,payload}),details:'{}',undoneAt:null};
}

test('zone events sync in both directions, including renames, reorders and recursive deletion',async t=>{
  const {a,b}=pair(t);
  const {folder,extract,cloze}=seed(a);
  const nodes=[folder,extract,cloze];
  b.importData(nodes,'zone-sync-test');
  (await StudyService.create(a)).register(cloze.id);
  (await StudyService.create(b)).register(cloze.id);
  const targets={};
  for(const [zone,id] of [['review',cloze.id],['system',extract.id]]){
    const root=a.zones.createContainer(zone,'父容器');
    const child=a.zones.createContainer(zone,'子容器',root);
    const sibling=a.zones.createContainer(zone,'同级');
    a.zones.moveContainer(zone,sibling,null,root,false);
    a.zones.moveCards(zone,[id],child);
    a.zones.renameContainer(zone,child,'已改名');
    targets[zone]={root,child};
  }
  const received=sync(a,b);
  assert.equal(received.zonesChanged,true);
  assert.ok(received.applied>0);
  for(const [zone,id] of [['review',cloze.id],['system',extract.id]]){
    assert.deepEqual(folderTree(a,zone),folderTree(b,zone));
    assert.equal(parent(b,zone,id),targets[zone].child);
    assert.equal(parent(b,zone,targets[zone].child),targets[zone].root);
  }
  b.zones.renameContainer('system',targets.system.child,'从另一端改名');
  b.zones.removeContainer('review',targets.review.root);
  a.query("INSERT INTO deck_settings VALUES(?,'{}',1)").run(targets.review.child);
  sync(b,a);
  assert.deepEqual(folderTree(a,'review'),folderTree(b,'review'));
  assert.deepEqual(folderTree(a,'system'),folderTree(b,'system'));
  assert.equal(parent(a,'review',cloze.id),defaults.review);
  assert.equal(parent(b,'review',cloze.id),defaults.review);
  assert.equal(a.zones.path('review',targets.review.child).length,0);
  assert.equal(a.query('SELECT 1 FROM deck_settings WHERE folder_id=?').get(targets.review.child),undefined);
  assert.equal(a.getNode(cloze.id).parentId,extract.id);
  assert.equal(b.getNode(extract.id).parentId,folder.id);
  assert.equal(sync(b,a).applied,0);
  assert.equal(sync(a,b).applied,0);
  for(const name of ['zoneCreateContainer','zoneRenameContainer','zoneMoveContainer','zoneRemoveContainer','zoneMoveCards'])
    assert.equal(isLocalChangeAction(name),true);
});

test('memberships and child containers survive arriving before both the card and the target',async t=>{
  const {a,b}=pair(t);
  const {folder,extract,cloze}=seed(a);
  (await StudyService.create(a)).register(cloze.id);
  const targets={};
  for(const [zone,id] of [['system',extract.id],['review',cloze.id]]){
    const root=a.zones.createContainer(zone,'晚到父容器');
    const child=a.zones.createContainer(zone,'晚到子容器',root);
    a.zones.moveCards(zone,[id],child);
    targets[zone]={root,child};
  }
  const events=memoryOps(a);
  const claims=events.filter(op=>Object.values(memberships).includes(op.action));
  assert.equal(applySyncOps(b,claims).applied,2);
  assert.equal(b.query("SELECT count(*) AS count FROM memory_events WHERE b_id='__membership__'").get().count,2);
  b.importData([folder,extract,cloze],'zone-sync-test');
  (await StudyService.create(b)).register(cloze.id);
  for(const [zone,id] of [['system',extract.id],['review',cloze.id]]){
    assert.equal(parent(b,zone,id),defaults[zone]);
    const childEvent=events.find(op=>op.action===scopes[zone]&&op.nodeId===targets[zone].child);
    const parentEvent=events.find(op=>op.action===scopes[zone]&&op.nodeId===targets[zone].root);
    assert.equal(applySyncOps(b,[childEvent]).applied,1);
    assert.equal(parent(b,zone,targets[zone].child),null);
    assert.equal(parent(b,zone,id),targets[zone].child);
    assert.equal(applySyncOps(b,[parentEvent]).applied,1);
    assert.equal(parent(b,zone,targets[zone].child),targets[zone].root);
    assert.deepEqual(a.zones.path(zone,id),b.zones.path(zone,id));
  }
});

test('simultaneous edits producing a parent cycle converge to the same acyclic tree',t=>{
  const {a,b}=pair(t);
  const first=a.zones.createContainer('review','A');
  const second=a.zones.createContainer('review','B');
  sync(a,b);
  a.zones.moveContainer('review',first,second);
  b.zones.moveContainer('review',second,first);
  const fromA=memoryOps(a),fromB=memoryOps(b);
  applySyncOps(a,fromB);
  applySyncOps(b,fromA);
  assert.deepEqual(folderTree(a,'review'),folderTree(b,'review'));
  const paths=[a.zones.path('review',first),a.zones.path('review',second)];
  assert.deepEqual(paths.map(path=>path.length).sort(),[1,2]);
});

test('equal-time zone events resolve consistently and expired overwritten events are collected',t=>{
  const {a,b}=pair(t);
  const {folder,extract}=seed(a);
  b.importData([folder,extract],'zone-sync-test');
  const at=Date.now()-100*86400000;
  const target='system-folder:late';
  const first=event('claim-a','system_card',extract.id,'__membership__','on',{containerId:defaults.system,position:2},at);
  const winner=event('claim-z','system_card',extract.id,'__membership__','on',{containerId:target,position:9},at);
  const off=event('folder-off','system_folder',target,'__container__','off',{},at+3);
  const on=event('folder-on','system_folder',target,'__container__','on',{title:'早先创建',parentId:null,position:3},at+1);
  const unknown=event('unknown','unknown',target,'__container__','on',{},at);
  const malformed=event('invalid-membership','system_card',extract.id,'__membership__','on',{containerId:defaults.review},at+50);
  assert.equal(applySyncOps(a,[unknown,malformed]).applied,0);
  assert.equal(applySyncOps(a,[first,winner,on,off]).applied,4);
  assert.equal(applySyncOps(b,[off,on,winner,first]).applied,2);
  for(const db of [a,b]){
    const row=db.query('SELECT folder_id,position FROM system_cards WHERE node_id=?').get(extract.id);
    assert.equal(row.folder_id,defaults.system);
    assert.equal(row.position,9);
    assert.ok(db.query('SELECT deleted_at FROM system_folders WHERE id=?').get(target).deleted_at);
    assert.equal(collectMemoryGarbage(db),2);
    assert.equal(collectMemoryGarbage(db),0);
    assert.ok(db.query('SELECT 1 FROM retired_memory_events WHERE event_id=?').get(first.id));
    assert.equal(applySyncOps(db,[first,on]).applied,0);
  }
  const revive=event('folder-revive','system_folder',target,'__container__','on',{title:'恢复',parentId:null,position:3},at+5);
  for(const db of [a,b]){
    assert.equal(applySyncOps(db,[revive]).applied,1);
    assert.equal(parent(db,'system',extract.id),target);
  }
});

test('a winning membership without a position uses the card position regardless of arrival order',t=>{
  const {a,b}=pair(t);
  const {folder,extract}=seed(a);
  b.importData([folder,extract],'zone-sync-test');
  const at=Date.now();
  const reordered=event('positioned','system_card',extract.id,'__membership__','on',{containerId:defaults.system,position:500},at);
  const unpositioned=event('unpositioned','system_card',extract.id,'__membership__','on',{containerId:defaults.system},at+1);
  applySyncOps(a,[reordered,unpositioned]);
  applySyncOps(b,[unpositioned,reordered]);
  assert.equal(a.zones.path('system',extract.id).at(-1).position,extract.position);
  assert.equal(b.zones.path('system',extract.id).at(-1).position,extract.position);
});
