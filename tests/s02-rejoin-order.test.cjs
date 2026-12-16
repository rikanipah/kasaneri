'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {tmpdir}=require('node:os');
const {join,resolve}=require('node:path');
const {mkdtempSync,rmSync}=require('node:fs');
const {Repository,StudyService,ContentJournal,openLibraryV48,collectSyncIds,collectSyncOps,applySyncOps,replayPendingSyncOps}=
  require(resolve('dist/storage-test.cjs'));

async function setup(t) {
  const root=mkdtempSync(join(tmpdir(),'operation-ledger-'));
  const peers=[];
  let now=Date.now()-120*86400000;
  t.after(()=>{for(const p of peers)p.db.close();rmSync(root,{force:true,recursive:true});});
  for(const side of ['A','B']){
    const path=join(root,side);
    const peer={path,db:(await openLibraryV48(path,join(root,'backups'),now)).repository};
    peers.push(peer);
    await init(peer);
  }
  async function init(p){
    p.s=await StudyService.create(p.db,()=>now);
    p.j=new ContentJournal(p.db);
  }
  const [a,b]=peers;
  const folder=a.db.create({kind:'folder',title:'合成夹'}).node.id;
  await a.s.hierarchyChanged();
  const make=(kind='topic',parentId=folder)=>{
    const id=a.db.create({kind,parentId,title:'合成卡',content:'合成题',answer:kind==='cloze'?'合成答':''}).node.id;
    a.s.register(id);
    return id;
  };
  const versions=[];
  const sendContent=async()=>{
    versions.push(...a.j.captureDirty());
    b.j.receive(versions);
    for(const {nodeId,result} of b.j.applyPending()){
      assert.equal(result.status,'applied');
      b.s.register(nodeId);
    }
    await b.s.hierarchyChanged();
  };
  const exported=(src,id)=>collectSyncOps(src.db,collectSyncIds(src.db,true)).filter(op=>op.nodeId===id);
  async function restart(){for(const p of peers){p.db.close();p.db=new Repository(p.path);await init(p);}}
  return {a,b,folder,make,sendContent,exported,tick:()=>now+=1000,restart,init,root,peers,versions};
}
const view=(p,id)=>{
 const q=p.db.query('SELECT enabled,due_at FROM review_cards WHERE node_id=?').get(id);
 const r=p.db.query('SELECT enabled,due_at FROM reading_state WHERE node_id=?').get(id);
 return {review:q.enabled,todo:r.enabled,due:r.due_at,origin:p.db.getSetting('todoOrigin:'+id)??null};
};
const {storedScheduleConflicts,isObsoleteConflict,resolveSyncConflict,collectSyncDecisions,applyClearMarkers,collectClearMarkers}=require(resolve('dist/storage-test.cjs'));
async function run(t,mode){
  const {a,b,folder,make,sendContent,exported,tick,restart,root,init,peers,versions}=await setup(t);
  const id=make('cloze');await sendContent();
  const c={path:join(root,'C')};
  c.db=(await openLibraryV48(c.path,join(root,'backups'),Date.now())).repository;
  peers.push(c);await init(c);
  for(const state of [true,false,true]){tick();a.s.setEnabled(id,state)}
  const events=exported(a,id);
  assert.equal(events.length,3);
  const [first,pause,last]=events;
  if(mode==='old'||mode==='wrong'){
    const data=JSON.parse(last.details);
    if(mode==='old')delete data.pauseId;
    else data.pauseId=first.id;
    last.details=JSON.stringify(data);
  }
  const send=(...ops)=>{const res=applySyncOps(b.db,ops);b.s.invalidate();return res};
  assert.equal(send(first).applied,1);
  assert.equal(send(last).conflicts.length,1);
  assert.equal(send(last).applied,0);
  await restart();
  const pending=()=>storedScheduleConflicts(b.db).filter(r=>!r.archived);
  assert.equal(pending().length,1);
  const record=pending()[0];
  assert.ok(!isObsoleteConflict(b.db,record.detail));
  const before=view(b,id);
  assert.equal(before.review,1);
  assert.equal(before.origin.paused,false);
  if(mode==='missing'){
    for(let i=0;i<3;i++){send(first,last);replayPendingSyncOps(b.db)}
    assert.equal(pending().length,1);assert.deepEqual(view(b,id),before);return;
  }
  if(mode==='clear'){
    tick();b.s.clearMemoryHistory(id);const cleared=view(b,id);
    send(...events);await restart();
    assert.deepEqual(view(b,id),cleared);
    assert.deepEqual(exported(b,id),[]);
    assert.equal(pending().length,0);return;
  }
  if(mode==='manual'){
    resolveSyncConflict(b.db,record.file,record.detail,'incoming');
    const chosen=view(b,id);
    send(pause);await restart();
    assert.deepEqual(view(b,id),chosen);
    assert.equal(collectSyncDecisions(b.db).length,1);return;
  }
  if(mode==='grade'){
    tick();
    const {item,sessionId}=b.s.startDeck(folder,'cards');
    b.s.grade({sessionId,token:item.token,revision:item.revision,rating:4});b.s.stop('cards');
    const review=()=>b.db.query('SELECT enabled,due_at,state FROM review_cards WHERE node_id=?').get(id);
    const graded=review();send(pause);await restart();assert.deepEqual(review(),graded);
    assert.equal(b.db.query('SELECT count(*) n FROM review_log WHERE node_id=?').get(id).n,1);
    return;
  }
  if(mode==='hold'){tick();b.s.setHold(id,true);send(pause);await restart();assert.equal(b.s.nodeState(id).hold,true);return;}
  if(mode==='extra'){tick();b.s.setPriority(id,9);}
  send(pause);await restart();
  if(!['ok','after-clear','relay'].includes(mode)){
    assert.ok(pending().some(r=>r.file===record.file));
    if(mode==='extra')assert.equal(b.db.getNode(id).priority,9);
    assert.ok(!isObsoleteConflict(b.db,record.detail));return;
  }
  assert.equal(pending().length,0);
  assert.equal(isObsoleteConflict(b.db,record.detail),true);
  assert.throws(()=>resolveSyncConflict(b.db,record.file,record.detail,'local'));
  assert.deepEqual(collectSyncDecisions(b.db),[]);
  assert.deepEqual(view(b,id),view(a,id));
  assert.deepEqual(b.s.cardInfo({id}).history,a.s.cardInfo({id}).history);
  for(const e of events)assert.deepEqual(exported(b,id).find(x=>x.id===e.id),e);
  if(mode!=='relay')for(const e of exported(b,id).reverse())applySyncOps(c.db,[e]);
  c.j.receive(versions);
  for(const {nodeId} of c.j.applyPending())c.s.register(nodeId);
  await c.s.hierarchyChanged();
  replayPendingSyncOps(c.db);
  if(mode==='relay'){
    const ids=b.db.sync.syncOpWindow(0,5000,true).ids;
    for(const op of collectSyncOps(b.db,ids).filter(op=>op.nodeId===id))applySyncOps(c.db,[op]);
    assert.deepEqual(view(c,id),view(a,id));
    assert.equal(storedScheduleConflicts(c.db).filter(r=>!r.archived).length,0);
  }
  for(const from of peers)for(const to of peers)if(from!==to)applySyncOps(to.db,exported(from,id));
  await restart();
  for(const p of peers){
    assert.deepEqual(view(p,id),view(a,id));
    assert.equal(storedScheduleConflicts(p.db).filter(r=>!r.archived).length,0);
    assert.deepEqual(p.s.cardInfo({id}).history,a.s.cardInfo({id}).history);
  }
  if(mode==='after-clear'){
    tick();a.s.clearMemoryHistory(id);
    assert.equal(applyClearMarkers(b.db,collectClearMarkers(a.db)).applied,1);
    send(...events);await restart();
    assert.deepEqual(exported(b,id),[]);
    assert.deepEqual(view(a,id),view(b,id));
  }
}
for(const mode of ['ok','missing','clear','manual','grade','hold','extra','old','wrong','relay','after-clear'])test('加入、暂停、再加入按 021 分包，'+mode,t=>run(t,mode));

for(const mode of ['ok','missing','changed','extra','wrong'])test('再加入先到，按 201 分包，'+mode,async t=>{
  const {a,b,make,sendContent,exported,tick,restart}=await setup(t);
  const id=make('cloze');
  tick();await sendContent();
  for(const state of [true,false,true]){tick();a.s.setEnabled(id,state)}
  const [first,pause,last]=exported(a,id);
  if(mode==='wrong')last.details=JSON.stringify({...JSON.parse(last.details),pauseId:first.id});
  if(mode==='changed'){
    const before=JSON.parse(first.beforeState);
    before.review.state=JSON.stringify({...JSON.parse(before.review.state),difficulty:3});
    first.beforeState=JSON.stringify(before);
  }
  const send=op=>{const result=applySyncOps(b.db,[op]);b.s.invalidate();return result};
  const pending=()=>storedScheduleConflicts(b.db).filter(r=>!r.archived);
  assert.equal(send(last).conflicts.length,1);
  await restart();
  assert.equal(send(first).applied,1);
  assert.equal(pending().length,1);
  if(mode==='extra'){tick();b.s.setPriority(id,9)}
  if(mode!=='missing')send(pause);
  await restart();
  for(const op of [last,first])assert.equal(send(op).applied,0);
  if(mode!=='ok'){
    assert.equal(pending().length,1);
    assert.equal(view(b,id).review,mode==='missing'?1:0);
    if(mode==='extra')assert.equal(b.db.getNode(id).priority,9);
    return;
  }
  assert.equal(pending().length,0);
  assert.deepEqual(view(b,id),view(a,id));
  assert.deepEqual(b.s.cardInfo({id}).history,a.s.cardInfo({id}).history);
  assert.deepEqual(collectSyncDecisions(b.db),[]);
});

for(const order of ['102','120','210']){
  for(const mode of ['complete','gap','wrong','extra','manual','mismatch','archived','third','rollback','tamper','tie']){
    test('双冲突分包 '+order+' '+mode,async t=>{
      const {a,b,make,sendContent,exported,tick,restart,peers,init,root,versions}=await setup(t);
      const id=make('cloze');
      tick();await sendContent();
      for(const enabled of [true,false,true]){tick();a.s.setEnabled(id,enabled)}
      const ops=exported(a,id);
      assert.equal(ops.length,3);
      if(mode==='wrong')ops[2].details=JSON.stringify({...JSON.parse(ops[2].details),pauseId:ops[0].id});
      if(mode==='tie')ops[1].reviewedAt=ops[0].reviewedAt;
      if(mode==='mismatch'){
        const before=JSON.parse(ops[0].beforeState);
        before.review.state=JSON.stringify({...JSON.parse(before.review.state),difficulty:3});
        ops[0].beforeState=JSON.stringify(before);
      }
      const send=op=>{const r=applySyncOps(b.db,[op]);b.s.invalidate();return r};
      const pending=p=>storedScheduleConflicts(p.db).filter(r=>!r.archived);
      const [x,y,z]=Array.from(order,i=>ops[i]);
      assert.equal(send(x).conflicts.length,1);
      await restart();
      if(mode==='manual'){
        const [r]=pending(b);
        resolveSyncConflict(b.db,r.file,r.detail,'local');
      }
      send(y);await restart();
      const prior=pending(b);
      if(mode!=='manual')assert.equal(prior.length,order==='102'?1:2);
      const seen=view(b,id);
      assert.equal(seen.review,order==='102'?1:0);
      if(mode==='gap'){
        for(const op of [x,y,x,y])assert.equal(send(op).applied,0);
        replayPendingSyncOps(b.db);await restart();
        assert.deepEqual(view(b,id),seen);
        assert.deepEqual(pending(b),prior);
        return;
      }

      if(mode==='third'){
        const file='9999_aaaaaaaaaaaaaaaaaaaa.json';
        b.db.setSetting('syncConflictRecord:'+file,{...prior[0],file});
      }
      if(mode==='tamper'){
        const record=prior[0];
        record.detail.local.beforeState='{}';
        b.db.setSetting('syncConflictRecord:'+record.file,record);
      }
      if(mode==='rollback'){
        const write=b.db.setSetting.bind(b.db);
        let count=0;
        b.db.setSetting=(key,value)=>{
          if(value?.reason==='replayed-rejoin' && ++count===2)throw Error('second archive');
          return write(key,value);
        };
        assert.throws(()=>send(z),/second archive/);
        await restart();
        assert.deepEqual(view(b,id),seen);
        assert.deepEqual(pending(b),prior);
        assert.ok(!exported(b,id).some(o=>o.id===z.id));
      }
      if(mode==='archived'){
        const record=prior[0];
        b.db.setSetting('syncConflictRecord:'+record.file,{...record,archived:true,reason:'test'});
      }
      if(mode==='extra'){tick();b.s.setPriority(id,9)}
      const result=send(z);await restart();
      for(const op of [z,x,y])assert.equal(send(op).applied,0);
      if(mode!=='complete'&&mode!=='rollback'){
        assert.ok(pending(b).length>0);
        assert.ok(!storedScheduleConflicts(b.db).some(r=>r.reason==='replayed-rejoin'));
        assert.notDeepEqual(view(b,id),view(a,id));
        if(mode==='manual')assert.equal(collectSyncDecisions(b.db).length,1);
        if(mode==='extra')assert.equal(b.db.getNode(id).priority,9);
        if(mode==='archived')assert.ok(storedScheduleConflicts(b.db).some(r=>r.reason==='test'));
        return;
      }
      const records=storedScheduleConflicts(b.db);
      assert.equal(records.length,2);
      assert.equal(pending(b).length,0);
      assert.equal(result.conflicts.length,0);
      for(const r of records){
        assert.equal(isObsoleteConflict(b.db,r.detail),true);
        assert.throws(()=>resolveSyncConflict(b.db,r.file,r.detail,'local'));
      }
      assert.deepEqual(collectSyncDecisions(b.db),[]);
      for(const op of ops)assert.deepEqual(exported(b,id).find(x=>x.id===op.id),op);
      const c={path:join(root,'C')};
      c.db=(await openLibraryV48(c.path,join(root,'backups'),Date.now())).repository;
      peers.push(c);await init(c);
      c.j.receive(versions);
      for(const {nodeId} of c.j.applyPending())c.s.register(nodeId);
      await c.s.hierarchyChanged();
      const ids=b.db.sync.syncOpWindow(0,5000,true).ids;
      applySyncOps(c.db,collectSyncOps(b.db,ids).filter(op=>op.nodeId===id));
      await restart();
      for(const p of [b,c]){
        assert.deepEqual(view(p,id),view(a,id));
        assert.deepEqual(p.s.cardInfo({id}).history,a.s.cardInfo({id}).history);
        assert.equal(pending(p).length,0);
        tick();p.s.setEnabled(id,false);
        const next=exported(p,id).find(o=>o.reviewedAt>ops[2].reviewedAt);
        assert.equal(JSON.parse(next.details).enrollmentId,ops[2].id);
      }
    });
  }
}
