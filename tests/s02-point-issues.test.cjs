const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const root=path.resolve(__dirname,'..');
const {Repository,openLibraryV48,exchangeReadingPoints}=require('../dist/storage-test.cjs');
const api=require('esbuild').build({
  entryPoints:[path.join(root,'src/sync/content-sync/reading-point-issues.ts')],
  bundle:true,format:'cjs',platform:'node',write:false,loader:{'.md':'text'},
}).then(({outputFiles})=>{
  const mod={exports:{}};
  new Function('module','exports','require',outputFiles[0].text)(mod,mod.exports,require);
  return mod.exports.listReadingPointIssues;
});
const mark=(id,name)=>({id,name,section:'question',ranges:[{start:0,end:2}]});
async function fixture(t){
  const list=await api;
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'readonly-issues-'));
  const open=new Set();
  t.after(()=>{for(const db of open)db.close();fs.rmSync(root,{recursive:true,force:true,maxRetries:3})});
  const dir=path.join(root,'a');
  const initial=(await openLibraryV48(dir,path.join(root,'bak'),Date.now())).repository;
  open.add(initial);
  const parentId=initial.create({kind:'folder',title:'folder'}).node.id;
  const id=initial.create({kind:'topic',parentId,title:'卡片标题',content:'正文材料'}).node.id;
  initial.close();
  open.delete(initial);
  for(const name of ['b','c','d'])fs.cpSync(dir,path.join(root,name),{recursive:true});
  const key='cardReadingPoints:'+id,history='syncPointHistoryV1:'+id;
  function side(name){
    let db;
    function reopen(){
      if(db){db.close();open.delete(db)}
      db=new Repository(path.join(root,name));open.add(db);
    }
    reopen();
    const sync=events=>exchangeReadingPoints(db,id,events).events;
    const write=points=>{db.setSetting(key,points);return sync()};
    const read=(limit=32)=>{
      const snapshot=()=>[db.query('SELECT total_changes() AS n').get().n,db.getSetting(key),db.getSetting(history)];
      const before=snapshot(),rows=[];
      let cursor=null,count=0;
      db.query('PRAGMA query_only=ON').run();
      try{
        do {
          const page=list(db,cursor,limit);
          rows.push(...page.items);cursor=page.next;
          assert.ok(++count<20);
        }while(cursor);
        assert.deepEqual(snapshot(),before);
      }finally{db.query('PRAGMA query_only=OFF').run()}
      return rows;
    };
    function close(){
      db.close();
      open.delete(db);
      db=undefined;
    }
    return {get db(){return db},sync,write,reopen,close,read};
  }
  const [a,b,c,d]=['a','b','c','d'].map(side);
  const initialEvents=a.write([mark('z','同名'),mark('a','同名')]);
  b.sync(initialEvents);c.sync(initialEvents);
  const left=a.write([mark('z','左改名'),mark('a','左改名')]);
  const right=b.write([]);
  const third=c.write([mark('z','第三端'),mark('a','同名')]);
  a.sync(right);a.sync(third);a.sync(right);
  b.sync(third);b.sync(left);
  return {list,id,a,b,c,d,history,left,right};
}

test('强制覆盖保留本机阅读点，旧分叉可从操作前存档找回，重连不再显示旧冲突',async t=>{
  const {createArchive,unpackArchive,restoreSnapshot,distributeRestore}=require('../dist/storage-test.cjs');
  const {a,b,id,list}=await fixture(t);
  const key='cardReadingPoints:'+id;
  for(const side of [a,b]){
    const dir=side.db.dataDir;
    const shared=require('node:crypto').randomUUID();
    const rows=side.read();
    assert.equal(rows.length,2);
    const adopted=side.db.getSetting(key);
    side.close();
    const prior=await createArchive(dir,'force');
    await unpackArchive(dir,prior.id,folder=>
      restoreSnapshot(folder,dir,async()=>{},distributeRestore(shared,undefined,true),undefined,prior,true));
    await unpackArchive(dir,prior.id,async folder=>{
      const saved=new Repository(path.join(folder,'library'));
      try{assert.deepEqual(list(saved).items,rows)}finally{saved.close()}
    });
    side.reopen();
    assert.deepEqual(side.read(),[]);
    const events=side.sync();
    side.reopen();
    side.sync(events);
    assert.deepEqual(side.db.getSetting(key),adopted);
    assert.deepEqual(side.read(),[]);
  }
});

test('三头和双头按点 ID 分页，删除显示原名，重开及只读重查不改变任何状态',async t=>{
  const {a,b,id}=await fixture(t);
  a.reopen();b.reopen();
  for(const side of [a,b]){
    const rows=side.read(1);
    assert.deepEqual(rows,side.read(64));
    assert.deepEqual(rows.map(r=>[r.cardId,r.title,r.pointId,r.status,r.branches.length]),[
      [id,'卡片标题','a','conflict',2],[id,'卡片标题','z','conflict',3]
    ]);
    for(const row of rows){
      assert.equal(row.local,side===a?'point':'deleted');
      assert.equal(row.cardState,'active');
      const removed=row.branches.find(branch=>branch.deleted);
      assert.equal(removed.name,'同名');
      assert.equal(removed.ranges,null);
      assert.equal(removed.adopted,side===b);
      assert.equal(row.branches.filter(branch=>branch.adopted).length,1);
      assert.deepEqual(row.branches.find(branch=>!branch.deleted).ranges,[{start:0,end:2}]);
    }
  }
});

test('缺共同前驱只报待补，补齐后冲突，待保护卡不擅自应用',async t=>{
  const {d,left,right,id}=await fixture(t);
  const children=[...left,...right].filter(e=>e.point==='a'&&e.parent);
  d.sync(children);
  assert.equal(d.read()[0].status,'missing-history');
  assert.deepEqual(d.read()[0].missing,[children[0].parent]);
  d.sync(left.filter(e=>e.point==='a'&&!e.parent));
  exchangeReadingPoints(d.db,id,left.filter(e=>e.point==='z'),true);
  assert.deepEqual(d.read().map(r=>[r.pointId,r.status,r.local]),[['a','conflict','unseen'],['z','deferred','unseen']]);
});

test('文档过期和回收站仍能找到分支，禁止给出不可靠的坐标',async t=>{
  const {a,id}=await fixture(t);
  a.db.save({id,revision:a.db.getNode(id).revision,content:'换了正文',answer:''});
  assert.ok(a.read().every(row=>row.branches.every(b=>!b.documentMatches&&b.ranges===null)));
  a.db.remove(id,'single');
  const rows=a.read();
  assert.equal(rows.length,2);
  assert.ok(rows.every(row=>row.cardState==='trash'&&row.branches.every(b=>b.ranges===null)));
});

test('空白页后继续，损坏历史单列，游标和页大小严格校验',async t=>{
  const {a,list,id,history}=await fixture(t);
  for(let i=0;i<66;i++)a.db.setSetting('cardReadingPoints:0000-00000000-0000-7000-8000-'+String(i).padStart(12,'0'),[]);
  const blank=list(a.db);
  assert.deepEqual(blank.items,[]);
  assert.equal(blank.next.pointId,null);
  assert.ok(blank.next.cardId<id);
  assert.equal(a.read(1).length,2);
  const data=a.db.getSetting(history);
  data.events[0].value.name='校验值不再匹配';
  a.db.setSetting(history,data);
  assert.deepEqual(a.read().map(r=>[r.cardId,r.status]),[[id,'invalid']]);
  assert.throws(()=>list(a.db,null,0));
  assert.throws(()=>list(a.db,null,65));
  assert.throws(()=>list(a.db,{cardId:id,pointId:'x'.repeat(129)}));
  assert.throws(()=>list(a.db,{cardId:'*',pointId:''}));
});
