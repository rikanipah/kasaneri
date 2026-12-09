// 中间版本删不掉——版本号里含父版本，改父就等于换号，父链还要给抢头/合并/首同步用。
const assert=require('node:assert/strict');
const {test}=require('node:test');
const {mkdtempSync}=require('node:fs'),os=require('node:os');
const {join}=require('node:path');
const {ContentJournal,Repository}=require('../dist/storage-test.cjs');

const deck={id:'10',parentId:null,sourceId:null,kind:'folder',title:'牌组',content:'',answer:'',anchor:null,position:1};
const card=id=>({id,parentId:'10',sourceId:null,kind:'cloze',title:'卡片 '+id,content:'正文 '+id,answer:'',anchor:null,position:2});

function fresh(){
  const root=mkdtempSync(join(os.tmpdir(),'content-gc-'));
  const db=new Repository(root);
  db.importData([deck,card('1000'),card('2000')],'gc-fixture');
  return db;
}
const count=(db,sql,...args)=>Number(db.query(sql).get(...args).n);

test('孤儿版本整棵回收，活卡片的版本一个不动',()=>{
  const db=fresh();
  try{
    const journal=new ContentJournal(db);
    journal.captureDirty();
    db.rename('1000','改一');
    journal.captureDirty();
    // 对端已经确认到当前水位
    journal.acknowledge('peer-1',journal.indexId(),Number(db.query('SELECT max(seq) AS seq FROM sync_content_versions').get().seq));
    // 把 2000 彻底删掉（不进垃圾桶）：它的版本就成了孤儿
    db.query('DELETE FROM nodes WHERE id=?').run('2000');
    const before=count(db,'SELECT count(*) AS n FROM sync_content_versions');
    const orphaned=count(db,"SELECT count(*) AS n FROM sync_content_versions WHERE node_id='2000'");
    assert.ok(orphaned>0,'2000 的版本还在（孤儿）');

    const result=journal.collectGarbage({olderThanMs:0,requiredPeerIds:['peer-1']});
    assert.equal(result.versions,orphaned);
    assert.equal(result.nodes,1);
    assert.equal(count(db,'SELECT count(*) AS n FROM sync_content_versions'),before-orphaned);
    assert.equal(count(db,"SELECT count(*) AS n FROM sync_content_versions WHERE node_id='2000'"),0);
    assert.ok(count(db,"SELECT count(*) AS n FROM sync_content_versions WHERE node_id='1000'")>0,'活卡片的版本必须留着');
    assert.equal(count(db,'SELECT count(*) AS n FROM sync_content_local'),count(db,'SELECT count(*) AS n FROM sync_content_local'));
  }finally{db.close();}
});

test('没有对端确认水位就一条都不删',()=>{
  const db=fresh();
  try{
    const journal=new ContentJournal(db);
    journal.captureDirty();
    db.query('DELETE FROM nodes WHERE id=?').run('2000');
    const before=count(db,'SELECT count(*) AS n FROM sync_content_versions');
    const result=journal.collectGarbage({olderThanMs:0,requiredPeerIds:['peer-1']});
    assert.equal(result.versions,0);
    assert.match(result.skipped,/水位/);
    assert.equal(count(db,'SELECT count(*) AS n FROM sync_content_versions'),before);
  }finally{db.close();}
});

test('还没到保留期的孤儿先留着',()=>{
  const db=fresh();
  try{
    const journal=new ContentJournal(db);
    journal.captureDirty();
    journal.acknowledge('peer-1',journal.indexId(),Number(db.query('SELECT max(seq) AS seq FROM sync_content_versions').get().seq));
    db.query('DELETE FROM nodes WHERE id=?').run('2000');
    const before=count(db,'SELECT count(*) AS n FROM sync_content_versions');
    const result=journal.collectGarbage({olderThanMs:90*24*60*60*1000,requiredPeerIds:['peer-1']});
    assert.equal(result.versions,0,'刚删的卡片要等保留期，别立刻回收');
    assert.equal(count(db,'SELECT count(*) AS n FROM sync_content_versions'),before);
  }finally{db.close();}
});

test('对端还没收到过的版本也不删：水位挡住',()=>{
  const db=fresh();
  try{
    const journal=new ContentJournal(db);
    journal.captureDirty();
    journal.acknowledge('peer-1',journal.indexId(),1);
    db.query('DELETE FROM nodes WHERE id=?').run('2000');
    const result=journal.collectGarbage({olderThanMs:0,requiredPeerIds:['peer-1']});
    assert.equal(result.versions,0,'序号高于对端水位的版本，对端还会来要，不能删');
  }finally{db.close();}
});


test('接收对端的高水位不能证明对端收到了本机，全部配置设备须确认',()=>{
 const a=fresh(),b=fresh();
 try{
  const local=new ContentJournal(a),remote=new ContentJournal(b);
  local.captureDirty();remote.captureDirty();
  for(let n=0;n<8;n++){b.rename('1000','remote '+n);remote.captureDirty();}
  const page=remote.listSince(0);
  local.receive(remote.readVersions(page.entries.map(e=>e.id)));
  local.savePeerSeq('peer-1',remote.indexId(),page.lastSeq);
  a.query("DELETE FROM nodes WHERE id='2000'").run();
  const countBefore=count(a,'SELECT count(*) n FROM sync_content_versions');
  const options={olderThanMs:0,requiredPeerIds:['peer-1','offline']};
  assert.equal(local.collectGarbage(options).versions,0);
  const highest=Number(a.query('SELECT max(seq) seq FROM sync_content_versions').get().seq);
  assert.equal(local.acknowledge('peer-1',local.indexId(),highest),true);
  assert.equal(local.collectGarbage(options).versions,0);
  assert.equal(count(a,'SELECT count(*) n FROM sync_content_versions'),countBefore);
  assert.equal(local.acknowledge('offline','old-generation',highest),false);
  assert.equal(local.acknowledge('offline',local.indexId(),highest+1),false);
  assert.equal(local.acknowledge('offline',local.indexId(),highest),true);
  assert.ok(local.collectGarbage(options).versions>0);
 }finally{a.close();b.close();}
});
