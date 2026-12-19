/** 移除导出使用隔离资料库验证数据变化、目标提交及失败重试。 */
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const test = require('node:test');
const { Worker } = require('node:worker_threads');
const { DatabaseClient, Repository, exportSelectedCardsToDirectory, removeExportedNodes } = require('../dist/storage-test.cjs');

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'kn-move-guard-'));
  const dir = join(root, 'source');
  const db = new Repository(dir);
  const folder = db.create({kind:'folder',title:'Folder'}).node.id;
  const id = db.create({kind:'topic',title:'Original',parentId:folder, content:'Body'}).node.id;
  const other = db.create({kind:'cloze',title:'Another',parentId:folder,content:'{{c1::Text}}'}).node.id;
  const targetDir = join(root,'target');
  const source = {id:'from',sharedId:'share-a',libraryDir:dir};
  const route = {...source,destination:{id:'to',sharedId:'share-b',libraryDir:targetDir}};
  let sequence=0;
  const stage = (ids=[id])=>exportSelectedCardsToDirectory(db,ids,join(root,'stage-'+(++sequence)));
  const finish = report=>removeExportedNodes(db,report.exportedCardIds,report.removableFolderIds);
  t.after(()=>{
    if(db.db.isOpen) db.close();
    rmSync(root,{recursive:true,force:true,maxRetries:3});
  });
  return {root,dir,db,id,folder,other,stage,finish,source,route,targetDir};
}

const conflict = /原卡片未删除|original cards were not removed|No originals were removed/i;
function exists(db,id) {
  return Boolean(db.query('SELECT 1 FROM nodes WHERE id=?').get(id));
}

for (const [name, edit] of [
  ['rename without revision', (db,id)=>db.query("UPDATE nodes SET title='Changed' WHERE id=?").run(id)],
  ['body and answer', (db,id)=>db.query("UPDATE nodes SET content='New',answer='Edited' WHERE id=?").run(id)],
  ['tag added', (db,id)=>db.query("INSERT INTO node_tags VALUES(?,'fresh')").run(id)],
  ['outside relation', (db,id,other)=>db.query("INSERT INTO card_relations(parent_id,child_id,kind) VALUES(?,?,'related')").run(...[id,other].sort())],
  ['dependency', (db,id,other)=>db.query("INSERT INTO card_dependency_overrides(prerequisite_id,dependent_id,mode) VALUES(?,?,'require')").run(id,other)],
  ['child linked', (db,id)=>db.create({kind:'topic',parentId:id,title:'New child'})],
  ['changed reading schedule', (db,id)=>db.query("INSERT OR REPLACE INTO reading_state(node_id,due_at,interval_ms,reps,enabled,revision) VALUES(?,25,15,1,1,2)").run(id)],
  ['new history', (db,id)=>db.query("INSERT INTO hist.reading_log(event_id,node_id,reviewed_at,action,before_state,after_state) VALUES('read',?,10,'read','{}','{}')").run(id)],
  ['new system classification', (db,id)=>db.query("INSERT OR REPLACE INTO system_cards(node_id,folder_id,position,updated_at) VALUES(?,'system-folder:default',1,99)").run(id)],
]) {
  test('move preserves changed source: '+name,t=>{
    const {db,id,other,stage,finish}=fixture(t);
    const before=stage();
    edit(db,id,other);
    assert.throws(()=>finish(before),conflict);
    assert.ok(exists(db,id));
    assert.ok(exists(db,other));
  });
}

test('folder selection rechecks members, including those added after staging',t=>{
  const {db,id,folder,stage,finish}=fixture(t);
  const report=stage([folder]);
  const child=db.create({kind:'topic',parentId:folder,title:'Added'}).node.id;
  assert.throws(()=>finish(report),conflict);
  for(const key of [folder,id,child])assert.ok(exists(db,key));
});

test('an unrelated edit does not invalidate the selected snapshot',t=>{
  const {db,id,other,stage,finish}=fixture(t);
  const report=stage();
  db.query("UPDATE nodes SET title='Safe change' WHERE id=?").run(other);
  assert.equal(finish(report).removed,1);
  assert.ok(!exists(db,id));
  assert.equal(db.query('SELECT title FROM nodes WHERE id=?').get(other).title,'Safe change');
});

test('same-size physical attachment substitution must not delete either asset or card',t=>{
  const {db,dir,id,stage,finish}=fixture(t);
  const hash=createHash('sha256').update('AAAA').digest('hex');
  const relative=hash.slice(0,2)+'/'+hash+'.png';
  mkdirSync(join(dir,'assets',hash.slice(0,2)),{recursive:true});
  const path=join(dir,'assets',relative);
  writeFileSync(path,'AAAA');
  db.query("INSERT INTO assets VALUES(?,'pic.png','image/png',4,?)").run(hash,relative);
  db.query("INSERT INTO node_assets(node_id,asset_id) VALUES(?,?)").run(id,hash);
  const report=stage();
  writeFileSync(path,'BBBB');
  assert.throws(()=>finish(report),conflict);
  assert.ok(exists(db,id));
  assert.equal(readFileSync(path,'utf8'),'BBBB');
  writeFileSync(path,'AAAA');
  db.query("UPDATE assets SET filename='another.png' WHERE id=?").run(hash);
  assert.throws(()=>finish(report),conflict);
  assert.ok(existsSync(path));
});

for(const phase of ['main','history','unrelated']){
  test('recheck at transaction boundary after a second connection commits: '+phase,t=>{
    const {db,dir,id,other,stage,finish}=fixture(t);
    const writer=new Repository(dir);
    try{
      const report=stage();
      const transaction=db.transaction.bind(db);
      db.transaction=fn=>{
        db.transaction=transaction;
        if(phase==='history') writer.query("INSERT INTO hist.reading_log(event_id,node_id,reviewed_at,action,before_state,after_state) VALUES('race',?,10,'read','{}','{}')").run(id);
        else writer.query("UPDATE nodes SET title='Parallel edit' WHERE id=?").run(phase==='main'?id:other);
        return transaction(fn);
      };
      if(phase==='unrelated') assert.equal(finish(report).removed,1);
      else assert.throws(()=>finish(report),conflict);
      assert.equal(exists(db,id),phase!=='unrelated');
      assert.ok(exists(db,other));
    }finally{writer.close();}
  });
}

async function clientFor(dir) {
  const worker = new Worker(resolve('dist/worker.cjs'),{workerData:{libraryDir:dir,trashDir:join(dir,'trash'),locale:'en'}});
  const client=new DatabaseClient(worker,()=>{});
  await client.ready;
  return client;
}

function inLibrary(dir,fn){
  const db=new Repository(dir);
  try{return fn(db);}finally{db.close();}
}

test('stale worker guard cannot clean a different library even with identical card ids',async t=>{
  const {root,db,id,dir,source,targetDir}=fixture(t);
  db.close();
  const first=await clientFor(dir);
  let staged;
  try{
    staged=await first.request('exportCardsStage',{ids:[id],source,targetLibraryDir:targetDir});
  }finally{await first.close();}
  // 保证文件与选择均有效，旧库凭据才是这里唯一的拒绝原因。
  const {exportLibraryPackage}=require('../dist/storage-test.cjs');
  const path=await exportLibraryPackage(targetDir,'Synthetic',join(root,'destination.kasaneri'));
  const written=lstatSync(path,{bigint:true});
  const file={path,stamp:[written.dev,written.ino,written.ctimeNs,written.mtimeNs,written.size].join(':')};
  assert.ok(staged.move);
  assert.deepEqual(staged.exportedCardIds,[id]);
  assert.deepEqual(staged.removableFolderIds,[]);
  const other=await clientFor(targetDir);
  try{
    await assert.rejects(other.request('removeExportedCards',{cardIds:[id],folderIds:[],move:staged.move,file}),conflict);
    await assert.rejects(other.request('exportCardsStage',{ids:[id],targetLibraryDir:join(root,'bad-stage'),source}),conflict);
  }finally{await other.close();}
  assert.ok(inLibrary(dir,x=>exists(x,id)));
  assert.ok(inLibrary(targetDir,x=>exists(x,id)));
});

function countCards(dir){
  return inLibrary(dir,db=>db.query("SELECT COUNT(*) AS n FROM nodes WHERE kind<>'folder' AND deleted_at IS NULL").get().n);
}

async function move(root,route,ids,attempt,afterStage) {
  const client=await clientFor(route.libraryDir);
  try{
    const path=join(root,'phase-'+attempt);
    const staged=await client.request('exportCardsStage',{ids,source:route,targetLibraryDir:path});
    if(afterStage) afterStage(staged);
    return await client.request('mergeIntoTargetLibrary',{sourceLibraryDir:path,targetLibraryDir:route.destination.libraryDir,libraryName:'Source',move:staged.move});
  }finally{await client.close();}
}
for(const changed of ['neither','source','destination']){
  test('restart after target commit recovers once; changed '+changed,async t=>{
    const {db,root,dir,id,route,targetDir}=fixture(t);
    db.db.exec("CREATE TRIGGER reject_cleanup BEFORE DELETE ON nodes WHEN old.kind='topic' BEGIN SELECT RAISE(ABORT,'simulate source busy'); END");
    db.close();
    await assert.rejects(move(root,route,[id],1),/simulate source busy/);
    assert.equal(countCards(targetDir),1);
    inLibrary(dir,source=>{
      assert.ok(exists(source,id));
      source.db.exec('DROP TRIGGER reject_cleanup');
      if(changed==='source') source.query("UPDATE nodes SET title='Later' WHERE id=?").run(id);
    });
    if(changed==='destination') inLibrary(targetDir,target=>target.query("UPDATE nodes SET title='Kept' WHERE kind='topic'").run());
    const retry=move(root,route,[id],2);
    if(changed==='neither') assert.equal((await retry).removed,1);
    else await assert.rejects(retry,conflict);
    assert.equal(countCards(targetDir),1);
    assert.equal(inLibrary(dir,source=>exists(source,id)),changed!=='neither');
    if(changed==='neither'){
      for(const path of [dir,targetDir]){
        assert.equal(inLibrary(path,x=>x.query("SELECT count(*) AS n FROM settings WHERE key GLOB 'moveReceipt:*' OR key GLOB 'movePending:*'").get().n),0);
      }
    }
  });
}

test('worker rejects a changed source before creating a target copy',async t=>{
  const {db,root,dir,id,route,targetDir}=fixture(t);
  db.close();
  await assert.rejects(move(root,route,[id],1,()=>inLibrary(dir,x=>x.query("UPDATE nodes SET title='Changed' WHERE id=?").run(id))),conflict);
  assert.equal(countCards(targetDir),0);
  assert.ok(inLibrary(dir,x=>exists(x,id)));
  assert.equal((await move(root,route,[id],2)).removed,1);
  assert.equal(countCards(targetDir),1);
});

test('removal preview uses the original expanded descendants, not copied ancestors or unrelated cards', async t => {
  const { db, dir, root, folder, id, other, source } = fixture(t);
  const child = db.create({kind:'topic',parentId:id,title:'Child'}).node.id;
  const elsewhere = db.create({kind:'folder',title:'Elsewhere'}).node.id;
  const unrelated = db.create({kind:'topic',parentId:elsewhere,title:'Outside'}).node.id;
  const client = await clientFor(dir);
  try {
    const inspect = ids => client.request('exportCardsStage', {ids, previewRemoval:true});
    const card = await inspect([id]);
    assert.deepEqual([...card.exportedCardIds].sort(), [id, child].sort());
    assert.deepEqual(card.removableFolderIds, []);
    const whole = await inspect([folder]);
    assert.deepEqual([...whole.exportedCardIds].sort(), [id, child, other].sort());
    assert.deepEqual(whole.removableFolderIds, [folder]);
    assert.ok(!whole.exportedCardIds.includes(unrelated));
    const newcomer = db.create({kind:'topic',parentId:id,title:'New descendant after acknowledgement'}).node.id;
    const rejected = join(root,'must-not-create-stage');
    await assert.rejects(client.request('exportCardsStage', {
      ids:[id], source, targetLibraryDir:rejected, expectedScope:card,
    }), conflict);
    assert.equal(existsSync(rejected),false);
    for (const selected of [id, child, newcomer, other, unrelated]) assert.ok(exists(db,selected));
    const current = await inspect([id]);
    const output = await client.request('exportCardsStage',{
      ids:[id], source, targetLibraryDir:join(root,'approved-stage'), expectedScope:current,
    });
    assert.deepEqual([...output.exportedCardIds].sort(), [id, child, newcomer].sort());
  } finally { await client.close(); }
});

test('a failed prepublish recheck never replaces an existing export destination', async t => {
  const {root,db,dir,id}=fixture(t);
  const {exportLibraryPackage} = require('../dist/storage-test.cjs');
  const destination=join(root,'destination.kasaneri');
  const old=Buffer.from('pre-existing synthetic destination');
  writeFileSync(destination,old);
  let checks=0;
  await assert.rejects(exportLibraryPackage(dir,'Synthetic',destination,async()=>{
    checks++;
    assert.deepEqual(readFileSync(destination),old);
    throw Error('selection changed before publication');
  }),/selection changed before publication/);
  assert.deepEqual(readFileSync(destination),old);
  assert.ok(exists(db,id));
  assert.equal(checks,1);
  assert.ok(!require('node:fs').readdirSync(root).some(file=>file.startsWith('destination.kasaneri.') && file.endsWith('.tmp')));
});
