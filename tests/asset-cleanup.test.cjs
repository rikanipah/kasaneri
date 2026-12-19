const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHash } = require('node:crypto');
const { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const { setImmediate: tick } = require('node:timers/promises');
const { Worker } = require('node:worker_threads');
const { DatabaseClient, Repository, exportLibraryPackage, mergeLibraryIntoRepository, removeExportedNodes, writeSnapshot, restoreSnapshot } = require('../dist/storage-test.cjs');

function fixture(t) {
  const parent=resolve(tmpdir());
  const root=mkdtempSync(join(parent,'kn-orphan-'));
  const db=new Repository(join(root,'library'));
  const open=[db];
  t.after(()=>{
    for(const repo of open) if(repo.db.isOpen) repo.close();
    assert.equal(dirname(resolve(root)),parent);
    assert.ok(basename(root).startsWith('kn-orphan-'));
    rmSync(root,{recursive:true,force:true});
  });
  return {root,db,reopen:(directory=db.dataDir)=>{
    const other=new Repository(directory);
    open.push(other);
    return other;
  }};
}
function asset(db,name='photo',nested=false) {
  const bytes=Buffer.from('asset:'+name);
  const id=createHash('sha256').update(bytes).digest('hex');
  const relativePath=(nested?id.slice(0,2)+'/':'')+id+'.png';
  const path=join(db.dataDir,'assets',relativePath);
  mkdirSync(dirname(path),{recursive:true});
  writeFileSync(path,bytes);
  const record={id,relativePath,filename:name+'.png',mime:'image/png',size:bytes.length};
  db.registerAsset(record);
  return {id,path,bytes,record,markup:'![[asset:'+id+']]'};
}
function card(db,content,answer='') {
  return db.create({kind:'cloze',parentId:db.ensureDefaultFolder(),title:'Test',content,answer}).node.id;
}
function pending(db) {
  return Number(db.query("SELECT count(*) n FROM settings WHERE key GLOB 'assetCleanup:*'").get().n);
}
async function drain(db) {
  for(let i=0;i<100&&pending(db);i++) await tick();
  assert.equal(pending(db),0);
}
for(const action of ['export','trash']) {
  test(action+': a registry rollback preserves nodes, both attachment files and ledger',async t=>{
    const {db}=fixture(t),a=asset(db,'content'),b=asset(db,'answer',true);
    const id=card(db,a.markup,b.markup);
    if(action==='trash') db.remove(id);
    const remove=()=>action==='trash'?db.trashPurge(id):removeExportedNodes(db,[id],[]);
    const archive=readdirSync(db.trashDir);
    db.db.exec("CREATE TRIGGER fixture_abort BEFORE DELETE ON assets BEGIN SELECT RAISE(ABORT,'fixture rollback'); END");
    assert.throws(remove,/fixture rollback/);
    assert.ok(db.getNode(id,true));
    assert.equal(pending(db),0);
    for(const f of [a,b]) {
      assert.ok(db.getAsset(f.id));
      assert.deepEqual(readFileSync(f.path),f.bytes);
    }
    db.db.exec('DROP TRIGGER fixture_abort');
    assert.throws(()=>db.transaction(()=>{
      remove();
      assert.ok(existsSync(a.path) && existsSync(b.path));
      throw Error('outer rollback');
    }),/outer rollback/);
    await tick();
    assert.deepEqual(readdirSync(db.trashDir),archive);
    assert.equal(pending(db),0);
    assert.ok(db.getNode(id,true));
    for(const f of [a,b]) {
      assert.ok(db.getAsset(f.id));
      assert.deepEqual(readFileSync(f.path),f.bytes);
    }
    remove();
    assert.ok(!db.getNode(id,true));
    assert.equal(pending(db),0);
    for(const f of [a,b]) {
      assert.ok(!db.getAsset(f.id));
      assert.ok(!existsSync(f.path));
    }
    assert.deepEqual(db.query('PRAGMA foreign_key_check').all(),[]);
  });
}

test('retained card, archived card, unindexed import, and alternate registration keep live attachments',t=>{
  const {db}=fixture(t);
  const [active,archived,legacy,alt,solo]=['active','archived','legacy','alias','solo'].map(n=>asset(db,n));
  const deleted=card(db,[active,archived,legacy,alt,solo].map(a=>a.markup).join(' '));
  card(db,active.markup);
  const soft=card(db,'saved',archived.markup); db.remove(soft);
  const raw=card(db,'legacy');
  db.query("UPDATE nodes SET answer=?,answer_objects='[]' WHERE id=?").run(legacy.markup,raw);
  db.registerAsset({...alt.record,id:'alias'});
  removeExportedNodes(db,[deleted],[]);
  for(const f of [active,archived,legacy,alt]) {
    assert.ok(db.getAsset(f.id));
    assert.deepEqual(readFileSync(f.path),f.bytes);
  }
  assert.ok(!existsSync(solo.path));
  assert.equal(pending(db),0);
});

test('interruption after outer COMMIT recovers on reopen, rechecks a new reference and never deletes a re-registered file', async t=>{
  const {db,reopen}=fixture(t);
  const retired=asset(db,'retired'),retained=asset(db,'retained'),reinserted=asset(db,'reinserted');
  const id=card(db,[retired,retained,reinserted].map(x=>x.markup).join(' '));
  db.transaction(()=>removeExportedNodes(db,[id],[]));
  assert.equal(pending(db),3);
  for(const f of [retired,retained,reinserted]) assert.ok(existsSync(f.path));
  card(db,retained.markup);
  db.registerAsset(reinserted.record);
  db.close();
  const reopened=reopen();
  await drain(reopened);
  assert.ok(!existsSync(retired.path));
  for(const f of [retained,reinserted]) {
    assert.ok(reopened.getAsset(f.id));
    assert.deepEqual(readFileSync(f.path),f.bytes);
  }
  assert.deepEqual(reopened.query('PRAGMA integrity_check').get().integrity_check,'ok');
});

test('a blocked file remains queued and retries on daily cleanup without touching siblings',async t=>{
  const {db,root}=fixture(t),f=asset(db);
  const id=card(db,f.markup);
  const saved=join(root,'saved.png');
  renameSync(f.path,saved);
  mkdirSync(f.path);
  const sibling=join(root,'assets',f.record.relativePath);
  mkdirSync(dirname(sibling),{recursive:true});writeFileSync(sibling,'other library');
  db.remove(id);db.trashPurge(id);
  assert.equal(pending(db),1);
  assert.ok(existsSync(f.path));
  rmSync(f.path,{recursive:true});
  renameSync(saved,f.path);
  db.trashCleanup();
  await drain(db);
  assert.ok(!existsSync(f.path));
  assert.equal(readFileSync(sibling,'utf8'),'other library');
});

test('an interrupted acknowledgement is idempotent when the physical file is already gone',async t=>{
  const {db,reopen}=fixture(t),f=asset(db);
  const id=card(db,f.markup);
  db.db.exec("CREATE TRIGGER block_ack BEFORE DELETE ON settings WHEN OLD.key GLOB 'assetCleanup:*' BEGIN SELECT RAISE(ABORT,'retry ack'); END");
  const logged=t.mock.method(console,'error',()=>{});
  removeExportedNodes(db,[id],[]);
  assert.equal(logged.mock.callCount(),1);
  assert.match(String(logged.mock.calls[0].arguments[1]),/retry ack/);
  assert.ok(!existsSync(f.path));assert.equal(pending(db),1);
  db.db.exec('DROP TRIGGER block_ack');
  db.close();
  const next=reopen();await drain(next);
  assert.ok(!next.getAsset(f.id));
});

test('a pending cleanup is not exported to settings sync or merged into another library; snapshot restores keep their own files',async t=>{
  const {db,root,reopen}=fixture(t),f=asset(db);
  const removed=card(db,f.markup);
  card(db,'survivor');
  db.transaction(()=>removeExportedNodes(db,[removed],[]));
  assert.equal(pending(db),1);
  assert.ok(!JSON.stringify(db.exportSyncedSettings()).includes('assetCleanup:'));
  db.close();
  const target=reopen(join(root,'other','library'));
  const peerFile=asset(target);
  mergeLibraryIntoRepository(target,db.dataDir,'source');
  assert.equal(pending(target),0);
  assert.deepEqual(readFileSync(peerFile.path),f.bytes);
  const snapshot=await writeSnapshot(db.dataDir,join(root,'snapshots'));
  const library=join(root,'restored','library');
  const original=reopen(library);
  await restoreSnapshot(snapshot,library,async()=>original.close());
  const restored=reopen(library);
  await drain(restored);
  assert.deepEqual(readFileSync(join(library,'assets',f.record.relativePath)),f.bytes);
  assert.ok(restored.getAsset(f.id));
  assert.ok(existsSync(f.path));
});

test('bounded batches resume over multiple pages after a competing library connection adds a reference',async t=>{
  const {db,reopen}=fixture(t);
  const held=asset(db,'new-reference');
  const files=Array.from({length:144},(_,i)=>asset(db,'batch-'+i));
  const gone=card(db,[held,...files].map(x=>x.markup).join(' '));
  db.transaction(()=>{for(let i=0;i<2350;i++) db.create({kind:'topic',title:'idle '+i,parentId:'folder:unfiled'});});
  const peer=reopen();
  removeExportedNodes(db,[gone],[]);
  assert.ok(pending(db)>0);
  card(peer,held.markup);
  await drain(db);
  assert.deepEqual(readFileSync(held.path),held.bytes);
  assert.ok(db.getAsset(held.id));
  assert.equal(files.filter(f=>existsSync(f.path)).length,0);
  assert.equal(db.query('SELECT count(*) n FROM assets').get().n,1);
});

test('desktop worker actions clean only the chosen synthetic library', async t=>{
  const {db,root}=fixture(t),a=asset(db,'export'),b=asset(db,'purge');
  const first=card(db,a.markup),second=card(db,b.markup);
  db.close();
  const worker=new Worker(resolve('dist/worker.cjs'),{workerData:{libraryDir:db.dataDir,trashDir:join(root,'trash'),locale:'en'}});
  const client=new DatabaseClient(worker,()=>{});
  try{
    await client.ready;
    const stage=join(root,'export-stage');
    const staged=await client.request('exportCardsStage',{
      ids:[first],targetLibraryDir:stage,source:{id:'source',sharedId:'source-set',libraryDir:db.dataDir},
    });
    assert.ok(staged.move);
    assert.deepEqual(staged.exportedCardIds,[first]);
    const path=await exportLibraryPackage(stage,'Synthetic',join(root,'export.kasaneri'));
    const written=lstatSync(path,{bigint:true});
    const file={path,stamp:[written.dev,written.ino,written.ctimeNs,written.mtimeNs,written.size].join(':')};
    const selection={cardIds:staged.exportedCardIds,folderIds:staged.removableFolderIds};
    const request={...selection,move:staged.move,file};
    const remove=payload=>client.request('removeExportedCards',payload);
    const read=id=>client.request('get',{id});
    const originals=await Promise.all([read(first),read(second)]);
    assert.deepEqual(originals.map(x=>x.id),[first,second]);
    const unchanged=async()=>{
      assert.deepEqual(await Promise.all([read(first),read(second)]),originals);
      assert.deepEqual(readFileSync(a.path),a.bytes);
      assert.deepEqual(readFileSync(b.path),b.bytes);
    };
    const invalid=/Invalid request|无效请求/i;
    for(const payload of [
      selection,{...selection,file},{...selection,move:staged.move},
      {...request,move:null},{...request,file:{}},{...request,file:{...file,stamp:' '}},
      {...request,cardIds:[first,null]},{...request,folderIds:[false]},
    ]){
      await assert.rejects(remove(payload),invalid);
      await unchanged();
    }
    const conflict=/原卡片未删除|original cards were not removed|No originals were removed/i;
    for(const payload of [
      {...request,move:{}},{...request,cardIds:[second]},
      {...request,file:{...file,stamp:file.stamp+'0'}},{...request,file:{...file,path:join(root,'missing.kasaneri')}},
    ]){
      await assert.rejects(remove(payload),conflict);
      await unchanged();
    }
    assert.equal((await remove(request)).removed,1);
    assert.equal(await read(first),null);
    assert.deepEqual(await read(second),originals[1]);
    assert.ok(!existsSync(a.path));
    assert.deepEqual(readFileSync(b.path),b.bytes);
    await client.request('remove',{id:second});
    await client.request('trashPurge',{id:second});
    assert.ok(!existsSync(b.path));
  }finally{await client.close();}
});
test('单文件历史单独持有附件，手动和自动清理均保留，恢复后可读',async t=>{
 const {db}=fixture(t),a=asset(db,'snapshot');
 const id=card(db,'原文',a.markup),other=card(db,a.markup);
 db.save({id,revision:db.getNode(id).revision,content:'新版',answer:''});
 db.remove(other);db.trashPurge(other);await drain(db);
 assert.equal(db.assetUsage().unused,0);
 assert.equal(db.trashUnusedAssets().moved,0);
 assert.deepEqual(readFileSync(a.path),a.bytes);
 assert.deepEqual(db.fileSnapshotRestore(db.fileSnapshotList()[0]),{changed:true});
 assert.equal(db.getNode(id).answer,a.markup);
 assert.deepEqual(readFileSync(a.path),a.bytes);
});

test('快照附件缺失或同尺寸损坏时不能覆盖现稿，补回后可重试',t=>{
 const {db}=fixture(t),a=asset(db,'old-snapshot');
 const id=card(db,a.markup);
 db.save({id,revision:db.getNode(id).revision,content:'现稿',answer:''});
 const [old]=db.fileSnapshotList();
 const away=a.path+'.away';
 renameSync(a.path,away);
 assert.throws(()=>db.fileSnapshotRestore(old),/附件缺失/);
 writeFileSync(a.path,Buffer.alloc(a.bytes.length));
 assert.throws(()=>db.fileSnapshotRestore(old),/附件缺失/);
 assert.equal(db.getNode(id).content,'现稿');
 assert.equal(db.fileSnapshotList().length,1);
 writeFileSync(a.path,a.bytes);
 assert.deepEqual(db.fileSnapshotRestore(old),{changed:true});
 assert.equal(db.getNode(id).content,a.markup);
});
