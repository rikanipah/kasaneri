const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { openLibraryV48, StudyService, Repository, ContentJournal, makeContentVersion } = require('../dist/storage-test.cjs');
const day = n => +new Date(2026,11,12+n,4);
const now = day(0)+5000;
async function fixture(t, withPoints=false) {
  const root = fs.mkdtempSync(join(tmpdir(),'kind-change-pair-'));
  const src = join(root,'src');
  const open = new Set();
  t.after(() => {
    for(const db of open) db.close();
    fs.rmSync(root,{recursive:true,force:true,maxRetries:3});
  });
  const first = (await openLibraryV48(src,join(root,'backup'),now)).repository;
  open.add(first);
  const parentId = first.create({kind:'folder',title:'folder'}).node.id;
  const id = first.create({kind:'cloze',title:'review',parentId,...(withPoints?{content:'front',answer:'answer'}:{})}).node.id;
  if(withPoints) first.setSetting('cardReadingPoints:'+id,{points:[
    {id:'q',name:'question',section:'question',ranges:[{start:0,end:4}]},
    {id:'a',name:'answer',section:'answer',ranges:[{start:0,end:2},{start:4,end:6}]},
  ]});
  const initial = await StudyService.create(first,()=>now);
  initial.register(id);
  initial.setEnabled(id,true);
  new ContentJournal(first).captureDirty();
  first.close();
  open.delete(first);
  for(const peer of ['peer','opposite','third']) fs.cpSync(src,join(root,peer),{recursive:true});
  async function side(dir) {
    const db = new Repository(join(root,dir));
    open.add(db);
    const study = await StudyService.create(db,()=>now);
    const journal = new ContentJournal(db);
    return {db,study,journal,id,
      state:()=>({
        kind:db.getNode(id).kind,
        origin:db.getSetting('todoOrigin:'+id),
        reading:db.query('SELECT enabled,due_at,reps,interval_ms,last_read_at FROM reading_state WHERE node_id=?').get(id),
        review:db.query('SELECT enabled,due_at,state FROM review_cards WHERE node_id=?').get(id),
      }),
      capture:()=>journal.captureDirty().find(v=>v.nodeId===id),
      receive:versions=>{journal.receive(versions);return journal.applyPending().find(r=>r.nodeId===id)?.result;},
    };
  }
  const source = await side('src');
  const cfg=source.study.config();
  await source.study.saveConfig({...cfg,settings:{...cfg.settings,readingInitialDays:12,readingPendingDays:8,newCardWaitDays:3}});
  const undo = source.study.changeKind(id,'topic').kindChangeUndo;
  const exit = source.capture();
  const reverse = () => {source.study.undoChangeKind(undo);return source.capture();};
  return {exit,reverse,source,peer:await side('peer'),opposite:await side('opposite'),third:await side('third')};
}

test('跨端按同源条件改型和撤销，不套用本端设置。乱序、重发、旧版哈希兼容',async t=>{
  const {exit,reverse,source,peer,opposite,third} = await fixture(t);
  const initial = peer.state();
  const legacy = structuredClone(exit);
  delete legacy.value.kindTransition;
  assert.equal(makeContentVersion(exit.nodeId,exit.parents,legacy.value).id,exit.id);
  const bad = structuredClone(exit);
  bad.value.kindTransition.origin.read++;
  assert.throws(()=>peer.journal.receive([bad]));
  assert.equal(peer.receive([exit]).status,'applied');
  assert.deepEqual(peer.state(),source.state());
  assert.equal(peer.state().reading.due_at,day(3));
  assert.equal(peer.state().origin.read,12);
  peer.receive([exit]);
  assert.deepEqual(peer.state(),source.state());
  const back = reverse();
  assert.equal(peer.receive([back]).status,'applied');
  assert.deepEqual(peer.state(),initial);
  assert.equal(opposite.receive([back]).reason,'history');
  opposite.receive([exit,back]);
  assert.deepEqual(opposite.state(),initial);
  const old = third.receive([legacy]);
  assert.equal(old.reason,'structure');
  assert.deepEqual(third.state(),initial);
});

test('远端新复习阻止改型，远端新待办评价阻止撤销，冲突可查且不改排程',async t=>{
  const {exit,reverse,peer,opposite}=await fixture(t);
  const session=peer.study.start(null,'cards');
  peer.study.grade({sessionId:session.sessionId,revision:session.item.revision,token:session.item.token,rating:3});
  const latest=peer.state();
  assert.equal(peer.receive([exit]).reason,'structure');
  assert.deepEqual(peer.state(),latest);
  assert.equal(peer.journal.listConflicts(true).length,1);
  assert.equal(opposite.receive([exit]).status,'applied');
  const later=await StudyService.create(opposite.db,()=>day(4));
  const {sessionId,item}=later.start(null,'reading');
  later.grade({sessionId,revision:item.revision,token:item.token,action:'read'});
  const rated=opposite.state();
  assert.equal(opposite.receive([reverse()]).reason,'structure');
  assert.deepEqual(opposite.state(),rated);
  assert.equal(opposite.journal.listConflicts(true).length,1);
});

test('旧版普通编辑仍同步，留存和清除后都不能被过期凭据恢复',async t=>{
  const {exit,reverse,peer,opposite,third}=await fixture(t);
  const ordinary = makeContentVersion(peer.id,exit.parents,{...peer.journal.readVersions(exit.parents)[0].value,title:'old edit'});
  assert.equal(third.receive([ordinary]).status,'applied');
  assert.equal(third.db.getNode(peer.id).title,'old edit');
  peer.study.setHoldBatch([peer.id],true);
  const held=peer.state();
  assert.equal(peer.receive([exit]).reason,'structure');
  assert.deepEqual(peer.state(),held);
  assert.equal(opposite.receive([exit]).status,'applied');
  assert.ok(opposite.db.getSetting('kindPrior:'+opposite.id));
  opposite.study.clearMemoryHistory(opposite.id);
  assert.equal(opposite.db.getSetting('kindPrior:'+opposite.id),null);
  assert.equal(opposite.db.getSetting('kindTransition:'+opposite.id),null);
  const cleared=opposite.state();
  assert.equal(opposite.receive([reverse()]).reason,'structure');
  assert.deepEqual(opposite.state(),cleared);
});

test('改型与撤销按本机阅读点移动，后续改名或删除拒绝整次撤销',async t=>{
  const {exit,reverse,source,peer,opposite,third}=await fixture(t,true);
  const key='cardReadingPoints:'+peer.id;
  const before=peer.db.getSetting(key);
  const local=structuredClone(before);
  local.points[1].name='local answer';
  peer.db.setSetting(key,local);
  for(const side of [peer,opposite,third]) {
    assert.equal(side.receive([exit]).status,'applied');
    side.receive([exit]);
    assert.deepEqual(side.state(),source.state());
    const moved=side.db.getSetting(key).points;
    assert.deepEqual(moved[0],before.points[0]);
    assert.equal(moved[1].section,'question');
    assert.deepEqual(moved[1].ranges,[{start:12,end:14},{start:16,end:18}]);
    assert.equal(moved[1].name,side===peer?'local answer':'answer');
  }
  const back=reverse();
  assert.equal(peer.receive([back]).status,'applied');
  assert.deepEqual(peer.db.getSetting(key),local);
  assert.deepEqual(peer.state(),source.state());
  for(const side of [opposite,third]) {
    const prior=side.state();
    const modified=side.db.getSetting(key);
    if(side===opposite) modified.points[1].name='new';
    else modified.points=[];
    side.db.setSetting(key,modified);
    assert.equal(side.receive([back]).reason,'structure');
    assert.equal(side.journal.listConflicts(true).length,1);
    assert.deepEqual(side.state(),prior);
    assert.deepEqual(side.db.getSetting(key),modified);
    assert.equal(side.db.getNode(peer.id).answer,'');
  }
});
