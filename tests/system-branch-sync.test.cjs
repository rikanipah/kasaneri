// 体系树的本地分支移动、事件同步与恢复必须保持同一份归属。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { join } = require('node:path');
const { Worker } = require('node:worker_threads');
const {
  DatabaseClient, collectSyncOps, applySyncOps, syncOpWindow, maxSyncOpSeq, replayPendingSyncOps,
} = require('../dist/storage-test.cjs');

const { fixture, all } = require('./system-branch-fixture.cjs');
const since = (db,cursor) => collectSyncOps(db,syncOpWindow(db,cursor,5000,true).ids);
const row = (db,node) => db.query('SELECT parent_card_id,folder_id,position FROM system_cards WHERE node_id=?').get(node.id);
const state = db => db.query('SELECT node_id,parent_card_id,folder_id,position,updated_at FROM system_cards ORDER BY node_id').all();
const path = (db,node) => db.zones.path('system',node.id).map(item => item.id);
const branch = (db,f) => [f.head,f.child,f.tail].map(card => row(db,card).folder_id);

for (const mode of ['folder','card']) {
  test('moving a system branch to a ' + mode + ' publishes every changed membership and survives removing the old folder', t => {
    const f = fixture(t);
    const {a,b,head,child,tail,other,peer,before,after,directory} = f;
    const cursor = maxSyncOpSeq(a);
    const target = mode === 'folder' ? after : other.id;
    const previousPositions = [child,tail].map(node => row(a,node).position);
    a.zones.moveCards('system',[head.id],target,mode === 'folder' ? other.id : peer.id,true);
    const changes = since(a,cursor);
    const members = changes.filter(op => op.action === 'system_card' && [head.id,child.id,tail.id].includes(op.nodeId));
    assert.deepEqual(members.map(op => op.nodeId).sort(),[head.id,child.id,tail.id].sort());
    assert.ok(members.every(op => JSON.parse(op.afterState).payload.containerId === after));
    assert.equal(changes.some(op => op.action === 'system_card_parent' && [child.id,tail.id].includes(op.nodeId)),false);
    applySyncOps(b,changes.toReversed());
    for (const db of [a,b]) {
      assert.deepEqual(branch(db,f), [after,after,after]);
      assert.deepEqual([child,tail].map(node => row(db,node).position),previousPositions);
      assert.deepEqual(path(db,tail),[after,...(mode === 'card' ? [other.id] : []),head.id,child.id,tail.id]);
      assert.equal(db.getNode(tail.id).parentId,directory.id);
      assert.equal(applySyncOps(db,all(a).reverse()).applied,0);
    }
    assert.deepEqual(a.zones.removeContainer('system',before).cards,[]);
    applySyncOps(b,all(a));
    assert.equal(row(b,child).parent_card_id,head.id);
    assert.equal(row(b,tail).parent_card_id,child.id);
    const snapshot = b.zones.removeContainer('system',after);
    applySyncOps(a,all(b).reverse());
    assert.equal(row(a,tail).parent_card_id,null);
    b.zones.restoreContainer('system',snapshot);
    applySyncOps(a,all(b));
    assert.deepEqual(path(a,tail),path(b,tail));
    assert.deepEqual(branch(a,f),[after,after,after]);
  });
}

test('system branch event failure rolls back membership, parent and event stream across reopen', t => {
  const f = fixture(t);
  const {a,head,other,tail,after,restart} = f;
  const before = state(a), cursor = maxSyncOpSeq(a);
  a.db.exec("CREATE TEMP TRIGGER reject_descendant BEFORE INSERT ON memory_events WHEN NEW.scope='system_card' AND NEW.a_id=(SELECT id FROM nodes WHERE title='孙') BEGIN SELECT RAISE(ABORT,'reject descendant'); END");
  assert.throws(() => a.zones.moveCards('system',[head.id],other.id),/reject descendant/);
  assert.deepEqual(state(a),before);
  assert.equal(maxSyncOpSeq(a),cursor);
  const reopened = restart(a);
  assert.deepEqual(state(reopened),before);
  reopened.zones.moveCards('system',[head.id],other.id);
  assert.deepEqual(branch(reopened,f),[after,after,after]);
  assert.equal(since(reopened,cursor).filter(op => op.nodeId === tail.id).length,1);
});

test('overlapping selections and a wide branch emit one event per change in bounded SQL batches', t => {
  const f = fixture(t);
  const {a,head,child,tail,directory,after} = f;
  const width = 513;
  const ids = Array.from({length:width},(_,i) => 'branch-leaf-'+i);
  a.transaction(() => {
    for (const [position,id] of ids.entries()) a.writeSyncedNode({...tail,id,title:id,position},null);
    a.zones.moveCards('system',ids,tail.id);
  });
  const cursor = maxSyncOpSeq(a);
  const core = a.zones.sql;
  const query = core.query;
  let count = 0;
  core.query = function(sql) { count++; return query.call(this,sql); };
  try { a.zones.moveCards('system',[head.id,child.id,head.id],after); }
  finally { core.query = query; }
  const members = since(a,cursor).filter(op => op.action === 'system_card');
  assert.equal(members.length,width+3);
  assert.equal(new Set(members.map(op => op.nodeId)).size,width+3);
  assert.equal(a.query('SELECT count(*) AS n FROM system_cards WHERE parent_card_id=? AND folder_id=?').get(tail.id,after).n,width);
  assert.equal(a.getNode(ids.at(-1)).parentId,directory.id);
  assert.ok(count < 48,'per-member SQL calls: '+count);
  const next = maxSyncOpSeq(a);
  a.zones.moveCards('system',[child.id],after);
  assert.equal(since(a,next).filter(op => ids.includes(op.nodeId)).length,0);
});

test('real worker serializes overlapping branch moves and undo, with no partial state visible to a second connection', async t => {
  const f = fixture(t);
  const {a,head,child,tail,other,before,after} = f;
  const b = f.connect('source');
  const worker = new Worker(join(__dirname,'../dist/worker.cjs'),{workerData:{libraryDir:a.dataDir,trashDir:a.trashDir}});
  const client = new DatabaseClient(worker, () => {});
  const call = (action,payload) => client.request(action,{zone:'system',...payload});
  try {
    await client.ready;
    b.db.exec('BEGIN');
    try {
      assert.deepEqual(branch(b,f),[before,before,before]);
      await assert.rejects(call('zoneMoveCards',{cardIds:[head.id],containerId:tail.id}));
      const concurrent = [
        call('zoneMoveCards',{cardIds:[head.id],containerId:other.id}),
        call('zoneMoveCards',{cardIds:[head.id],containerId:after}),
      ];
      await Promise.all(concurrent);
      assert.deepEqual(branch(b,f),[before,before,before]);
    } finally { b.db.exec('ROLLBACK'); }
    assert.deepEqual(branch(a,f),[after,after,after]);
    assert.equal(row(a,head).parent_card_id,null);
    assert.equal(row(a,child).parent_card_id,head.id);
    const snapshot = await call('zoneRemoveContainer',{id:after});
    assert.ok(snapshot.cards.some(card => card.id === tail.id));
    await call('zoneRestoreContainer',{snapshot});
    assert.deepEqual((await call('zonePath',{id:tail.id})).map(item => item.id),[after,head.id,child.id,tail.id]);
  } finally { await client.close(); }
});

test('a parent event arriving before the child survives restart, creation and duplicate replay', t => {
  const f = fixture(t);
  const {a,head,child,other,directory} = f;
  let c = f.connect('late-child');
  c.importData([directory,head,other],'early');
  const old = all(a);
  const parent = old.find(op => op.action==='system_card_parent' && op.nodeId===child.id);
  applySyncOps(c,old.filter(op => op.action==='system_folder' || [head.id,child.id,other.id].includes(op.nodeId)));
  c = f.restart(c);
  c.writeSyncedNode(child,null);
  assert.equal(row(c,child).parent_card_id,head.id);
  assert.equal(applySyncOps(c,[parent]).applied,0);
  a.zones.moveCards('system',[child.id],other.id);
  const newer = all(a).filter(op => op.nodeId===child.id && !old.some(before => before.id===op.id));
  applySyncOps(c,newer);
  applySyncOps(c,old);
  assert.equal(row(c,child).parent_card_id,other.id);
  assert.equal(row(c,child).folder_id,f.after);
});

test('a late child never reattaches after a newer detach and a cycle cannot be introduced by replay', t => {
  const f = fixture(t);
  const {a,head,child,directory,before} = f;
  const old = all(a);
  const parent = old.find(op => op.action==='system_card_parent' && op.nodeId===child.id);
  a.zones.moveCards('system',[child.id],before);
  const c = f.connect('late-off');
  c.importData([directory,head],'early');
  applySyncOps(c,all(a).filter(op => op.nodeId===child.id).reverse());
  c.writeSyncedNode(child,null);
  applySyncOps(c,[parent]);
  assert.equal(row(c,child).parent_card_id,null);
  const cycle = {...parent, id:'memory:cycle-replay', nodeId:head.id, reviewedAt:parent.reviewedAt+100,
    afterState:JSON.stringify({...JSON.parse(parent.afterState),a:head.id,b:child.id})};
  assert.equal(applySyncOps(f.b,[cycle]).applied,0);
  assert.equal(row(f.b,head).parent_card_id,null);
  assert.equal(row(f.b,child).parent_card_id,head.id);
});

function memoryEvent(name,scope,a,b,state,payload,reviewedAt) {
  return {id:'memory:'+name,kind:'memory',nodeId:a,action:scope,reviewedAt,beforeState:'{}',
    afterState:JSON.stringify({scope,a,b,state,payload}),details:'{}',rating:null,algorithmVersion:null,undoneAt:null};
}

test('restored system memberships can arrive before the folder without admitting claims from the deletion interval', t => {
  const {a,b,head,other,after} = fixture(t);
  const at = Date.now()+1000;
  const off = memoryEvent('folder-off','system_folder',after,'__container__','off',{},at);
  const on = memoryEvent('folder-on','system_folder',after,'__container__','on',{title:'恢复',parentId:null,position:1},at+100);
  const concurrent = memoryEvent('in-between','system_card',head.id,'__membership__','on',{containerId:after,position:8},at+50);
  const restored = memoryEvent('at-revival','system_card',other.id,'__membership__','on',{containerId:after,position:9},at+100);
  applySyncOps(a,[off,concurrent,restored,on]);
  applySyncOps(b,[off,on,restored,concurrent]);
  for (const db of [a,b]) {
    assert.equal(row(db,other).folder_id,after);
    assert.equal(row(db,other).position,9);
    assert.equal(row(db,head).folder_id,'system-folder:default');
  }
});

test('a parent that arrives after the edge can be replayed after restart without waiting for study registration', t => {
  const f = fixture(t);
  const {a,head,child,directory} = f;
  let c = f.connect('late-parent');
  c.importData([directory,child],'early');
  const parent = all(a).find(op => op.action==='system_card_parent' && op.nodeId===child.id);
  assert.equal(applySyncOps(c,[parent]).deferred,1);
  assert.equal(row(c,child).parent_card_id,null);
  assert.equal(replayPendingSyncOps(c).applied,0);
  c = f.restart(c);
  c.writeSyncedNode(head,null);
  assert.equal(replayPendingSyncOps(c).applied,1);
  assert.equal(row(c,child).parent_card_id,head.id);
  assert.equal(replayPendingSyncOps(c).applied,0);
  assert.equal(applySyncOps(c,[parent]).applied,0);
  assert.equal(c.query("SELECT count(*) AS n FROM settings WHERE key GLOB 'syncPendingOp:*'").get().n,0);
});

test('a newer reparent retires a waiting edge; incompatible parents cannot obstruct valid pending work', t => {
  const f = fixture(t);
  const {a,head,child,other,directory} = f;
  const c = f.connect('new-parent');
  c.importData([directory,child,other],'early');
  const parent = all(a).find(op => op.action==='system_card_parent' && op.nodeId===child.id);
  const invalid = memoryEvent('not-material','system_card_parent',child.id,directory.id,'on',{},parent.reviewedAt+2);
  assert.equal(applySyncOps(c,[parent,parent]).deferred,2);
  assert.equal(c.query("SELECT count(*) AS n FROM settings WHERE key GLOB 'syncPendingOp:*'").get().n,1);
  assert.equal(applySyncOps(c,[invalid]).skipped,1);
  const newer = memoryEvent('attach-latest','system_card_parent',child.id,other.id,'on',{},parent.reviewedAt+1);
  assert.equal(applySyncOps(c,[newer]).applied,1);
  assert.equal(replayPendingSyncOps(c).skipped,1);
  assert.equal(c.query("SELECT count(*) AS n FROM settings WHERE key GLOB 'syncPendingOp:*'").get().n,0);
  c.writeSyncedNode(head,null);
  assert.equal(applySyncOps(c,[parent]).applied,0);
  assert.equal(row(c,child).parent_card_id,other.id);
});

test('a missing parent backlog beyond a replay page cannot starve a ready edge; failed replay remains retryable', t => {
  const f = fixture(t);
  const {a,head,child,tail,directory} = f;
  const c = f.connect('backlog');
  c.importData([directory,child,tail],'early');
  const parent = all(a).find(op => op.action==='system_card_parent' && op.nodeId===child.id);
  const put = c.query('INSERT INTO settings(key,value) VALUES(?,?)');
  c.transaction(() => {
    for (let i=0;i<5001;i++) {
      const waiting = memoryEvent('waiting-'+i,'system_card_parent',tail.id,'unavailable-'+i,'on',{},100+i);
      put.run('syncPendingOp:'+waiting.id, JSON.stringify(waiting));
    }
  });
  assert.equal(applySyncOps(c,[parent]).deferred,1);
  c.writeSyncedNode(head,null);
  c.db.exec("CREATE TEMP TRIGGER block_parent BEFORE INSERT ON memory_events WHEN NEW.scope='system_card_parent' BEGIN SELECT RAISE(ABORT,'retry parent'); END");
  assert.throws(() => replayPendingSyncOps(c),/retry parent/);
  assert.equal(row(c,child).parent_card_id,null);
  assert.ok(c.getSetting('syncPendingOp:'+parent.id));
  c.db.exec('DROP TRIGGER block_parent');
  assert.equal(replayPendingSyncOps(c).applied,1);
  assert.equal(row(c,child).parent_card_id,head.id);
  assert.equal(c.query("SELECT count(*) AS n FROM settings WHERE key GLOB 'syncPendingOp:*'").get().n,5001);
  const off = memoryEvent('detach-tail','system_card_parent',tail.id,child.id,'off',{},Date.now());
  applySyncOps(c,[off]);
  assert.equal(replayPendingSyncOps(c).skipped,5000);
  assert.equal(replayPendingSyncOps(c).skipped,1);
  assert.equal(c.query("SELECT count(*) AS n FROM settings WHERE key GLOB 'syncPendingOp:*'").get().n,0);
});


test('a newer ancestor move cannot split a concurrently reparented branch from its live parent', t => {
  const f = fixture(t);
  const {a,b,head,child,tail,other,after} = f;
  const third = a.zones.createContainer('system','第三处');
  applySyncOps(b,all(a));
  const at = Date.now()+500;
  const clock = t.mock.method(Date,'now',()=>at+2);
  a.zones.moveCards('system',[head.id],third);
  clock.mock.mockImplementation(()=>at+1);
  b.zones.moveCards('system',[child.id],other.id);
  clock.mock.restore();
  const left=all(a),right=all(b);
  applySyncOps(a,right);
  applySyncOps(b,left.toReversed());
  for(const db of [a,b]){
    assert.equal(row(db,head).folder_id,third);
    assert.equal(row(db,child).parent_card_id,other.id);
    assert.deepEqual([child,tail].map(node => row(db,node).folder_id),[after,after]);
    assert.equal(applySyncOps(db,[...left,...right]).applied,0);
    assert.equal(all(db).length,new Set([...left,...right].map(op=>op.id)).size);
  }
  const detach = memoryEvent('detach-after-race','system_card_parent',child.id,other.id,'off',{},at+3);
  const reopened = f.restart(b);
  applySyncOps(reopened,[detach]);
  applySyncOps(reopened,right);
  assert.equal(row(reopened,child).parent_card_id,null);
  assert.deepEqual([child,tail].map(node => row(reopened,node).folder_id),[third,third]);
});

test('a late historical folder removal corrects the deletion interval without undoing revival', t => {
  const f = fixture(t);
  const {a,b,head,child,tail,other,after} = f;
  const at=Date.now()+500;
  const off=memoryEvent('past-removal','system_folder',after,'__container__','off',{},at);
  const on=memoryEvent('past-revive','system_folder',after,'__container__','on',{title:'恢复',parentId:null,position:1},at+60);
  const claim=memoryEvent('past-claim','system_card',head.id,'__membership__','on',{containerId:after,position:7},at+30);
  applySyncOps(a,[off,on,claim]);
  applySyncOps(b,[on,claim]);
  const reopened = f.restart(b);
  const correction = applySyncOps(reopened,[off]);
  assert.equal(correction.applied,0);
  assert.equal(correction.zonesChanged,true);
  for (const db of [a,reopened]) {
    assert.deepEqual(branch(db,f),Array(3).fill('system-folder:default'));
    assert.equal(row(db,child).parent_card_id,head.id);
    assert.equal(row(db,tail).parent_card_id,child.id);
    assert.equal(row(db,head).position,7);
    assert.equal(row(db,other).folder_id,after);
    assert.equal(applySyncOps(db,[off,on,claim]).zonesChanged,undefined);
  }
});

test('a failed branch projection rolls back the incoming event and retries once after restart', t => {
  const f=fixture(t);
  const {a,b,head,after,before} = f;
  const claim=memoryEvent('retry-projection','system_card',head.id,'__membership__','on',{containerId:after,position:5},Date.now()+500);
  const cursor=maxSyncOpSeq(a);
  a.db.exec("CREATE TEMP TRIGGER reject_projection BEFORE UPDATE OF folder_id ON system_cards WHEN NEW.node_id=(SELECT id FROM nodes WHERE title='孙') BEGIN SELECT RAISE(ABORT,'reject branch projection'); END");
  assert.throws(()=>applySyncOps(a,[claim]),/reject branch projection/);
  assert.deepEqual(branch(a,f),Array(3).fill(before));
  assert.equal(maxSyncOpSeq(a),cursor);
  const opened=f.restart(a);
  assert.equal(applySyncOps(opened,[claim]).applied,1);
  assert.equal(applySyncOps(opened,[claim]).applied,0);
  assert.deepEqual(branch(opened,f),Array(3).fill(after));
  assert.equal(since(opened,cursor).length,1);
  applySyncOps(b,since(opened,cursor));
  assert.deepEqual(branch(b,f),Array(3).fill(after));
});

test('restoring a removed branch emits a detach for a root reparented in the meantime', async t => {
  const f=fixture(t);
  const {a,b,head,child,tail,other,before,after} = f;
  const worker = new Worker(join(__dirname,'../dist/worker.cjs'),{workerData:{libraryDir:a.dataDir,trashDir:a.trashDir}});
  const client = new DatabaseClient(worker, () => {});
  const call = (action,payload) => client.request(action,{zone:'system',...payload});
  try {
    await client.ready;
    const snapshot=await call('zoneRemoveContainer',{id:before});
    const removed=all(a);
    applySyncOps(b,removed);
    const cursor=maxSyncOpSeq(a);
    await call('zoneMoveCards',{cardIds:[head.id],containerId:other.id});
    const interim=since(a,cursor);
    applySyncOps(b,interim);
    assert.equal(row(b,head).parent_card_id,other.id);
    assert.equal(row(b,head).folder_id,after);
    const moved=maxSyncOpSeq(a);
    await call('zoneRestoreContainer',{snapshot});
    const restored=since(a,moved);
    const detached=restored.filter(op=>op.nodeId===head.id && op.action==='system_card_parent');
    assert.equal(detached.length,1);
    assert.equal(JSON.parse(detached[0].afterState).state,'off');
    assert.equal(JSON.parse(detached[0].afterState).b,other.id);
    applySyncOps(b,restored.toReversed());
    const reopened=f.restart(b);
    applySyncOps(reopened,[...interim,...removed]);
    for(const db of [a,reopened]) {
      assert.equal(row(db,head).parent_card_id,null);
      assert.equal(row(db,child).parent_card_id,head.id);
      assert.deepEqual(branch(db,f),Array(3).fill(before));
      assert.deepEqual(path(db,tail),[before,head.id,child.id,tail.id]);
    }
  } finally { await client.close(); }
});

test('a child added while a folder is removed stays with the restored branch without a new parent event', t => {
  const f=fixture(t);
  const {a,b,head,peer,before,after,other} = f;
  const snapshot=a.zones.removeContainer('system',before);
  assert.equal(snapshot.cards.some(card=>card.id===peer.id),false);
  a.zones.moveCards('system',[head.id],other.id);
  a.zones.moveCards('system',[peer.id],head.id);
  applySyncOps(b,all(a));
  assert.equal(row(b,peer).folder_id,after);
  const cursor=maxSyncOpSeq(a);
  a.zones.restoreContainer('system',snapshot);
  const restored=since(a,cursor);
  assert.equal(restored.some(op=>op.nodeId===peer.id && op.action==='system_card_parent'),false);
  applySyncOps(b,restored.toReversed());
  for(const db of [a,f.restart(b)]) {
    assert.equal(row(db,peer).parent_card_id,head.id);
    assert.equal(row(db,peer).folder_id,before);
    assert.deepEqual(path(db,peer),[before,head.id,peer.id]);
  }
});

test('a purged parent awaiting content reconstruction must not occupy an eligible replay slot', t => {
  const {a,child}=fixture(t);
  const id='parent-pending-rebuild';
  const incoming=memoryEvent('wait-rebuild','system_card_parent',child.id,id,'on',{},Date.now()+600);
  assert.equal(applySyncOps(a,[incoming]).deferred,1);
  a.query("INSERT INTO trash(node_id,deleted_at,kind,title,purged_at) VALUES(?,1,'material','待重建',2)").run(id);
  a.query("INSERT INTO sync_content_pending(node_id) VALUES(?)").run(id);
  assert.equal(replayPendingSyncOps(a).deferred,0);
  assert.ok(a.getSetting('syncPendingOp:'+incoming.id));
  a.query('DELETE FROM sync_content_pending WHERE node_id=?').run(id);
  assert.equal(replayPendingSyncOps(a).skipped,1);
  assert.equal(a.query('SELECT node_id FROM sync_discarded_events WHERE event_id=?').get(incoming.id).node_id,id);
  assert.equal(a.query("SELECT count(*) AS n FROM settings WHERE key GLOB 'syncPendingOp:*'").get().n,0);
});

test('a reconstructed parent is replayed once and keeps the pending edge on a failed retry', t => {
  const f=fixture(t);
  const {a,directory,head,child}=f;
  let c=f.connect('rebuilding');
  c.importData([directory,child],'early');
  const op=all(a).find(item=>item.nodeId===child.id && item.action==='system_card_parent');
  assert.equal(applySyncOps(c,[op]).deferred,1);
  c.query("INSERT INTO trash(node_id,deleted_at,kind,title,purged_at) VALUES(?,1,'material','待重建',2)").run(head.id);
  c.query("INSERT INTO sync_content_pending(node_id) VALUES(?)").run(head.id);
  for(let i=0;i<2;i++) assert.equal(replayPendingSyncOps(c).deferred,0);
  c.writeSyncedNode(head,null);
  c.query('DELETE FROM sync_content_pending WHERE node_id=?').run(head.id);
  c.db.exec("CREATE TEMP TRIGGER fail_rebuilt_parent BEFORE INSERT ON memory_events WHEN NEW.scope='system_card_parent' BEGIN SELECT RAISE(ABORT,'rebuild retry'); END");
  assert.throws(()=>replayPendingSyncOps(c),/rebuild retry/);
  assert.equal(row(c,child).parent_card_id,null);
  assert.ok(c.getSetting('syncPendingOp:'+op.id));
  c=f.restart(c);
  assert.equal(replayPendingSyncOps(c).applied,1);
  assert.equal(row(c,child).parent_card_id,head.id);
  assert.equal(replayPendingSyncOps(c).applied,0);
  assert.equal(c.query('SELECT count(*) AS n FROM sync_discarded_events WHERE event_id=?').get(op.id).n,0);
});

test('a restore in the same clock tick publishes membership no earlier than folder revival', t => {
  const f=fixture(t);
  const {a,b,before,head}=f;
  const at=Date.now()+500;
  const clock=t.mock.method(Date,'now',()=>at);
  a.zones.renameContainer('system',before,'同一刻');
  const snapshot=a.zones.removeContainer('system',before);
  const cursor=maxSyncOpSeq(a);
  a.zones.restoreContainer('system',snapshot);
  clock.mock.restore();
  const restored=since(a,cursor);
  const folder=restored.find(op=>op.action==='system_folder' && op.nodeId===before);
  const card=restored.find(op=>op.action==='system_card' && op.nodeId===head.id);
  assert.ok(card.reviewedAt>=folder.reviewedAt);
  applySyncOps(b,all(a).toReversed());
  for(const db of [a,b]) assert.deepEqual(branch(db,f),Array(3).fill(before));
});

test('a backward clock restores equal-named folders by id without overwriting a newer peer move', t => {
  const f=fixture(t);
  const {a,b,before,head,other,after,peer} = f;
  const nested=a.zones.createContainer('system','重名',before);
  a.zones.moveCards('system',[other.id],nested);
  const at=Date.now()+500;
  const clock=t.mock.method(Date,'now',()=>at+70);
  a.zones.renameContainer('system',before,'重名');
  clock.mock.mockImplementation(()=>at+170);
  a.zones.renameContainer('system',nested,'重名');
  applySyncOps(b,all(a));
  clock.mock.mockImplementation(()=>at-1000);
  const snapshot=a.zones.removeContainer('system',before);
  const removed=all(a);
  const cursor=maxSyncOpSeq(a);
  clock.mock.mockImplementation(()=>at-2000);
  a.zones.restoreContainer('system',snapshot);
  const restored=since(a,cursor);
  const latest=maxSyncOpSeq(b);
  clock.mock.mockImplementation(()=>at+250);
  b.zones.moveCards('system',[head.id],after);
  const newer=since(b,latest);
  clock.mock.restore();
  for(const [card,folder] of [[head,before],[other,nested]]) {
    const member=restored.find(op=>op.action==='system_card' && op.nodeId===card.id);
    const revive=restored.find(op=>op.action==='system_folder' && op.nodeId===folder);
    assert.equal(member.reviewedAt,revive.reviewedAt);
  }
  applySyncOps(a,newer);
  applySyncOps(b,restored.toReversed());
  applySyncOps(b,removed.toReversed());
  for (const db of [a,b]) {
    assert.deepEqual(branch(db,f),Array(3).fill(after));
    assert.equal(row(db,other).folder_id,nested);
    assert.equal(row(db,peer).folder_id,nested);
    assert.equal(row(db,peer).parent_card_id,other.id);
    assert.equal(applySyncOps(db,[...restored,...newer]).applied,0);
  }
});
