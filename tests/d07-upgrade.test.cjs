const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {DatabaseSync}=require('node:sqlite');
const {Repository,StudyService,openLibraryV48,validateSnapshot,writeSnapshot,restoreSnapshot,readSnapshotSchemaVersion}=require('../dist/storage-test.cjs');
const now=+new Date(2026,11,15,12);
function fixture(t){
 const root=fs.mkdtempSync(join(tmpdir(),'d07-'));
 const dir=join(root,'library'),out=join(root,'safety');
 t.after(()=>fs.rmSync(root,{force:true,recursive:true}));
 return {dir,out,root};
}
function seed(dir){
 const db=new Repository(dir);
 try{
  const parentId=db.create({kind:'folder',title:'folder'}).node.id;
  const [a,b]=['one','two'].map(title=>db.create({parentId,kind:'topic',title,content:'abc'}).node.id);
  db.query('UPDATE nodes SET priority=1 WHERE id=?').run(a);
  db.query("INSERT INTO card_relations(parent_id,child_id,kind) VALUES(?,?,'memory')").run(a,b);
  db.setSetting('studySettings',{rescheduleOnChange:true,readingPerDay:0,newCardWaitDays:3,customCss:'test'});
  return a;
 }finally{db.close()}
}
function raw(dir,fn){
 const db=new DatabaseSync(join(dir,'library.sqlite'));
 try{return fn(db)}finally{db.close()}
}
function fingerprint(dir){
 return raw(dir,db=>['PRAGMA user_version','SELECT * FROM card_relations','SELECT * FROM nodes ORDER BY id',
 'SELECT * FROM settings ORDER BY key','SELECT * FROM reading_state ORDER BY node_id',
 "SELECT name,sql FROM sqlite_schema WHERE type IN ('index','trigger','table') ORDER BY name"].map(sql=>db.prepare(sql).all()));
}
test('D07 backup must succeed outside library before any 47 to 48 change',async t=>{
 const {dir,out}=fixture(t);seed(dir);const before=fingerprint(dir);
 fs.writeFileSync(out,'occupied');
 await assert.rejects(openLibraryV48(dir,out,now));
 await assert.rejects(openLibraryV48(dir,join(dir,'nested'),now));
 assert.equal(fs.existsSync(join(dir,'nested')),false);
 assert.deepEqual(fingerprint(dir),before);
 assert.equal(fs.readFileSync(out,'utf8'),'occupied');
});
test('D07 failure at final receipt rolls back all DDL and data, retains verified backup and permits retry',async t=>{
 const {dir,out}=fixture(t);const a=seed(dir);
 raw(dir,db=>db.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON settings WHEN NEW.key='libraryUpgradeV48' BEGIN SELECT RAISE(ABORT,'cut-before-version');END;"));
 const before=fingerprint(dir);
 await assert.rejects(openLibraryV48(dir,out,now),/cut-before-version/);
 assert.deepEqual(fingerprint(dir),before);
 const saved=fs.readdirSync(out);assert.equal(saved.length,1);
 const stage=await validateSnapshot(join(out,saved[0]));
 assert.deepEqual(fingerprint(stage),before);
 raw(dir,db=>db.exec('DROP TRIGGER fail_receipt'));
 const {repository:db,backup}=await openLibraryV48(dir,out,now);
 try{
  assert.equal(fs.readdirSync(out).length,2);assert.notEqual(backup,join(out,saved[0]));
  assert.equal(db.info().schemaVersion,48);
  assert.equal(db.query('SELECT priority FROM nodes WHERE id=?').get(a).priority,9);
  assert.equal(db.query('SELECT kind FROM card_relations').get().kind,'related');
  assert.equal(db.getSetting('libraryUpgradeV48').previousRescheduleOnChange,true);
  assert.deepEqual(db.getSetting('studySettings'),{rescheduleOnChange:false,readingPerDay:0,newCardWaitDays:3,customCss:'test'});
 }finally{db.close()}
});
test('D07 overlapping opens publish one backup, preserve new 0 and user opt-in across restart',async t=>{
 const {dir,out}=fixture(t);const a=seed(dir);
 const opened=await Promise.all([openLibraryV48(dir,out,now),openLibraryV48(dir,out,now)]);
 try{
  assert.equal(opened.filter(x=>x.backup).length,1);assert.equal(fs.readdirSync(out).length,1);
  for(const {repository:db} of opened)assert.equal(db.ascendingTodoPriority,true);
  const db=opened[0].repository;
  db.setSetting('studySettings',{rescheduleOnChange:true});
  db.query('UPDATE nodes SET priority=0 WHERE id=?').run(a);
 }finally{for(const {repository:db} of opened)db.close()}
 const {repository:db,backup}=await openLibraryV48(dir,out,now+86400000);
 try{
  assert.equal(backup,null);
  assert.equal(db.getSetting('studySettings').rescheduleOnChange,true);
  assert.equal(db.query('SELECT priority FROM nodes WHERE id=?').get(a).priority,0);
  assert.equal(db.getSetting('libraryUpgradeV48').at,now);
 }finally{db.close()}
});
test('D07 fresh library and restored 48 snapshot keep defaults and do not rebase again',async t=>{
 const {dir,out,root}=fixture(t);
 const {repository:db,backup}=await openLibraryV48(dir,out,now);
 try{
  assert.equal(backup,null);assert.equal(fs.existsSync(out),false);
  const study=await StudyService.create(db,()=>now);
  assert.equal(study.config().settings.rescheduleOnChange,false);
  assert.equal(db.info().schemaVersion,48);
 }finally{db.close()}
 const snap=await writeSnapshot(dir,out);
 const next=join(root,'recovered');fs.mkdirSync(next);
 await restoreSnapshot(snap,next,async()=>{});
 const opened=await openLibraryV48(next,out,now+86400000);
 try{
  assert.equal(opened.backup,null);
  assert.equal(opened.repository.getSetting('todoAlgorithmV1').at,now);
 }finally{opened.repository.close()}
});
test('D07 refuses forged 48 metadata in both startup and snapshot reader',async t=>{
 const {dir,out}=fixture(t);seed(dir);
 raw(dir,db=>db.exec('PRAGMA user_version=48'));
 assert.throws(()=>readSnapshotSchemaVersion(join(dir,'library.sqlite')));
 await assert.rejects(openLibraryV48(dir,out,now));
 assert.throws(()=>new Repository(dir));
 assert.equal(fs.existsSync(out),false);
});
test('D07 backs up the original 46 before running the existing upgrade chain',async t=>{
 const {dir,out}=fixture(t);seed(dir);
 raw(dir,db=>db.exec('PRAGMA user_version=46'));
 const {repository,backup}=await openLibraryV48(dir,out,now);
 try{
  assert.equal(repository.info().schemaVersion,48);
  assert.equal(readSnapshotSchemaVersion(join(await validateSnapshot(backup),'library.sqlite')),46);
 }finally{repository.close()}
});
test('D07 active desktop startup prepares the library before the actual worker serves it',async t=>{
 const {prepareLibraryV48,DatabaseClient}=require('../dist/storage-test.cjs');
 const {Worker}=require('node:worker_threads');
 const {resolve}=require('node:path');
 const {dir,out,root}=fixture(t);
 const id=seed(dir);
 for(let i=0;i<2;i++){
  const trashDir=join(root,'trash');
  await prepareLibraryV48(dir,out,trashDir);
  const client=new DatabaseClient(new Worker(resolve('dist/worker.cjs'),{workerData:{libraryDir:dir,trashDir,expectedSchema:48,locale:'en'}}),()=>{});
  try{
   await client.ready;
   assert.equal((await client.request('info')).schemaVersion,48);
   assert.equal((await client.request('get',{id})).priority,9);
   assert.equal((await client.request('configGet')).settings.rescheduleOnChange,false);
  }finally{await client.close()}
 }
 assert.equal(fs.readdirSync(out).length,1);
});

test('47 版验证备份期间主库和历史库均禁止并发写入，失败后释放写锁', async t => {
  const { openWithBackupV48 } = require('../dist/storage-test.cjs');
  const { dir } = fixture(t);
  seed(dir);
  raw(dir, db => db.exec("DELETE FROM settings WHERE key='ankiTrainingContextV1'"));
  const before = fingerprint(dir);
  const writers = ['library.sqlite', 'history.sqlite'].map(name => new DatabaseSync(join(dir, name), { timeout: 0 }));
  try {
    const stop = Error('停止校验');
    await assert.rejects(openWithBackupV48(dir, async () => {
      assert.deepEqual(fingerprint(dir), before);
      for (const writer of writers) assert.throws(() => writer.exec('BEGIN IMMEDIATE'), { errcode: 5 });
      throw stop;
    }, now), error => error === stop);
    assert.deepEqual(fingerprint(dir), before);
    for (const writer of writers) writer.exec('BEGIN IMMEDIATE; ROLLBACK');
  } finally {
    for (const writer of writers) writer.close();
  }
});
