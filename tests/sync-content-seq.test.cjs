const assert=require('node:assert/strict');
const {test}=require('node:test');
const {mkdtempSync}=require('node:fs'),os=require('node:os');
const {join}=require('node:path');
const {ContentJournal,Repository}=require('../dist/storage-test.cjs');

const deck={id:'10',parentId:null,sourceId:null,kind:'folder',title:'牌组',content:'',answer:'',anchor:null,position:1};
const card={id:'1000',parentId:'10',sourceId:null,kind:'cloze',title:'卡片',content:'正文',answer:'',anchor:null,position:2,priority:null};

function fresh(){
  const root=mkdtempSync(join(os.tmpdir(),'content-seq-'));
  const db=new Repository(root);
  db.importData([deck,card],'seq-fixture');
  return db;
}

test('schema 21：每个内容版本都有唯一递增序号',()=>{
  const db=fresh();
  try{
    const version=Number(db.query('PRAGMA user_version').get().user_version);
    // 21 版起才有 seq 列；后续版本继续沿用，只要求不低于 21。
    assert.ok(version>=21,'内容版本序号从 schema 21 开始');
    const a=new ContentJournal(db);
    a.captureDirty();
    db.rename('1000','改一');
    a.captureDirty();
    const rows=db.query('SELECT version_id,seq FROM sync_content_versions ORDER BY seq').all();
    assert.ok(rows.length>=2);
    const seqs=rows.map(row=>Number(row.seq));
    assert.deepEqual(seqs,[...seqs].sort((x,y)=>x-y));
    assert.equal(new Set(seqs).size,seqs.length,'序号不重复');
    assert.ok(seqs.every(seq=>Number.isSafeInteger(seq)&&seq>0));
  }finally{db.close();}
});

test('按水位增量列版本：分页不重不漏，序号严格递增',()=>{
  const db=fresh();
  try{
    const a=new ContentJournal(db);
    a.captureDirty();
    for(const title of ['改二','改三','改四']){
      db.rename('1000',title);
      a.captureDirty();
    }
    const all=a.listSince(0,100);
    assert.equal(all.more,false);
    assert.ok(all.entries.length>=4);
    for(let index=1;index<all.entries.length;index++){
      assert.ok(all.entries[index].seq>all.entries[index-1].seq);
    }
    assert.equal(all.lastSeq,all.entries.at(-1).seq);

    const firstPage=a.listSince(0,2);
    assert.equal(firstPage.entries.length,2);
    assert.equal(firstPage.more,true);
    const rest=a.listSince(firstPage.lastSeq,100);
    const seen=new Set(firstPage.entries.map(entry=>entry.id));
    assert.ok(rest.entries.every(entry=>!seen.has(entry.id)),'第二批不和第一批重叠');
    assert.deepEqual(rest.entries.map(entry=>entry.id),
      all.entries.slice(2).map(entry=>entry.id),'两批拼起来等于全量');

    assert.deepEqual(a.listSince(all.lastSeq,10).entries,[],'水位到头后没有增量');
    assert.throws(()=>a.listSince(0,0),/分页参数无效/);
  }finally{db.close();}
});

test('对端水位按索引代次隔离，换库后退回全量',()=>{
  const db=fresh();
  try{
    const a=new ContentJournal(db);
    const indexId=a.indexId();
    assert.match(indexId,/^[0-9a-f-]{36}$/);
    assert.equal(a.indexId(),indexId,'同一库代次稳定');
    assert.equal(a.peerSeq('peer-a',indexId),0);
    a.savePeerSeq('peer-a',indexId,7);
    assert.equal(a.peerSeq('peer-a',indexId),7);
    assert.equal(a.peerSeq('peer-a','另一个代次'),0,'代次不同就退回 0');
    assert.equal(a.peerSeq('peer-b',indexId),0,'不同设备互不影响');
  }finally{db.close();}
});

test('跨端：按水位只拉对端新增的版本',()=>{
  const root=mkdtempSync(join(os.tmpdir(),'content-seq-pull-'));
  const first=new Repository(join(root,'a')),second=new Repository(join(root,'b'));
  try{
    for(const db of [first,second])db.importData([deck,card],'seq-fixture');
    const a=new ContentJournal(first),b=new ContentJournal(second);
    a.captureDirty();b.captureDirty();
    const indexId=a.indexId();

    const pull=b=>{
      let since=b.peerSeq('a',indexId),pulled=0;
      for(;;){
        const page=a.listSince(since,2);
        b.receive(a.readVersions(b.missingVersionIds(page.entries.map(entry=>entry.id))));
        since=page.lastSeq;pulled+=page.entries.length;
        b.savePeerSeq('a',indexId,since);
        if(!page.more)break;
      }
      return pulled;
    };

    assert.ok(pull(b)>0);
    assert.equal(pull(b),0,'没有新版本时增量是空的');
    first.rename('1000','对端又改了一次');
    const [change]=a.captureDirty();
    assert.ok(pull(b)>=1);
    b.applyPending();
    assert.equal(second.getNode('1000').title,'对端又改了一次');
    assert.ok(change.id);
  }finally{first.close();second.close();}
});


test('删除末尾历史并重新打开后，新版本仍超过旧接收水位',()=>{
 const db=fresh();
 let reopened;
 try{
  const journal=new ContentJournal(db);
  journal.captureDirty();
  db.rename('1000','tail');journal.captureDirty();
  const floor=journal.listSince(0).lastSeq,indexId=journal.indexId(),dir=db.dataDir;
  db.query('DELETE FROM sync_content_local WHERE node_id=?').run('1000');
  db.query('DELETE FROM sync_content_versions WHERE node_id=?').run('1000');
  db.close();
  reopened=new Repository(dir);
  const next=new ContentJournal(reopened);
  reopened.rename('1000','new');next.captureDirty();
  assert.equal(next.indexId(),indexId);
  assert.ok(next.listSince(floor).entries.length>0);
  const highest=next.listSince(0).lastSeq;
  next.receive(next.readVersions(next.listSince(0).entries.map(e=>e.id)));
  assert.equal(next.listSince(0).lastSeq,highest,'重复接收不分配新序号');
 }finally{if(reopened)reopened.close();}
});

test('旧库启用持久序号时换代，旧入站水位只用于拉取',()=>{
 const db=fresh();
 try{
  const journal=new ContentJournal(db);journal.captureDirty();
  const old=journal.indexId();
  db.setSetting('syncContentSequence',null);
  journal.savePeerSeq('remote','remote-generation',999);
  const upgraded=new ContentJournal(db);
  assert.notEqual(upgraded.indexId(),old);
  assert.equal(upgraded.peerSeq('remote','remote-generation'),999);
  assert.equal(upgraded.acknowledge('peer',old,0),false);
 }finally{db.close();}
});
