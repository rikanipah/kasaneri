const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { openLibraryV48, Repository, StudyService, ContentJournal, exchangeReadingPoints, withReadingPointSave, READING_POINT_HANDLERS } = require('../dist/storage-test.cjs');
const mark = (id, name=id) => ({id,name,section:'answer',ranges:[{start:0,end:2},{start:4,end:5}]});

async function pair(t) {
  const root=fs.mkdtempSync(join(tmpdir(),'reading-point-pair-'));
  const open=new Set();
  t.after(()=>{for(const db of open) db.close();fs.rmSync(root,{recursive:true,force:true,maxRetries:3})});
  const first=(await openLibraryV48(join(root,'a'),join(root,'bak'),Date.now())).repository;
  open.add(first);
  const parentId=first.create({kind:'folder',title:'root'}).node.id;
  const id=first.create({parentId,kind:'cloze',title:'test',content:'front',answer:'answer'}).node.id;
  const s=await StudyService.create(first);
  s.register(id);
  new ContentJournal(first).captureDirty();
  first.close();
  open.delete(first);
  fs.cpSync(join(root,'a'),join(root,'b'),{recursive:true});
  const key='cardReadingPoints:'+id;
  function side(dir) {
    let db;
    const reopen=()=>{
      if(db){db.close();open.delete(db)}
      db=new Repository(join(root,dir));
      open.add(db);
    };
    reopen();
    const raw=()=>db.getSetting(key);
    const proof=()=>({revision:db.getNode(id).revision,raw:raw()});
    return {id,key,reopen,get db(){return db},raw,proof,
      write:value=>db.setSetting(key,value),
      sync:events=>exchangeReadingPoints(db,id,events),
      send:body=>READING_POINT_HANDLERS.syncPointsExport({repository:db},body,body),
      receive:body=>READING_POINT_HANDLERS.syncPointsReceive({repository:db},body,body),
    };
  }
  return [side('a'),side('b')];
}

test('新增改名删除、后代先到、重开补前驱、重复旧事件不复活',async t=>{
  const [a,b]=await pair(t);
  a.write([mark('p')]);
  const [first]=a.sync().events;
  a.write([mark('p','renamed')]);
  const second=a.sync().events.at(-1);
  assert.deepEqual(b.sync([second]).deferred,['p']);
  assert.equal(b.raw(),null);
  b.reopen();
  assert.deepEqual(b.sync([first]).applied,['p']);
  assert.deepEqual(b.raw(),a.raw());
  a.write([]);
  const removal=a.sync().events.at(-1);
  assert.equal(removal.value,null);
  assert.deepEqual(b.sync([removal]).applied,['p']);
  assert.deepEqual(b.raw(),[]);
  b.reopen();
  assert.deepEqual(b.sync([second,removal,first]).applied,[]);
  assert.deepEqual(b.raw(),[]);
});

for(const swapped of [false,true]) test('同一点并发改名与删除同时保留，其他点独立合并 '+swapped,async t=>{
  let [a,b]=await pair(t);
  a.write([mark('p')]);
  b.sync(a.sync().events);
  if(swapped) [a,b]=[b,a];
  a.write({version:1,points:[mark('p','renamed'),mark('left')]});
  b.write([mark('right')]);
  const remote=b.sync();
  const result=a.sync(remote.events);
  assert.deepEqual(result.applied,['right']);
  assert.equal(result.conflicts.length,1);
  const branches=result.conflicts[0];
  assert.deepEqual(new Set(branches.map(e=>e.value?.name??null)),new Set([null,'renamed']));
  assert.deepEqual(a.raw(),{version:1,points:[mark('p','renamed'),mark('left'),mark('right')]});
  assert.deepEqual(b.sync(result.events.reverse()).conflicts,[branches]);
  assert.deepEqual(b.raw(),[mark('right'),mark('left')]);
  a.reopen();b.reopen();
  for(const side of [a,b]){
    const state=side.sync(remote.events);
    assert.deepEqual(state.conflicts,[branches]);
    assert.deepEqual(state.applied,[]);
    assert.equal(state.events.length,5);
  }
});

test('改型点先到必须等待正文，确认同一版本后不重复平移，撤销只复原一次',async t=>{
  const [a,b]=await pair(t);
  a.write([mark('p')]);
  b.sync(a.sync().events);
  const s=await StudyService.create(a.db);
  const source=new ContentJournal(a.db),target=new ContentJournal(b.db);
  const original=b.proof();
  const undo=withReadingPointSave(a.db,a.id,()=>s.changeKind(a.id,'topic')).kindChangeUndo;
  const exit=source.captureDirty();
  assert.equal(a.sync().needsDocumentCheck,false);
  const moved=a.sync();
  assert.deepEqual(b.sync(moved.events).deferred,['p']);
  assert.deepEqual(b.raw(),original.raw);
  target.receive(exit);
  assert.equal(target.apply(a.id).status,'applied');
  assert.equal(b.sync().needsDocumentCheck,false);
  assert.equal(b.sync().events.length,2);
  assert.deepEqual(b.raw(),a.raw());
  assert.equal(b.raw()[0].ranges[0].start,12);
  withReadingPointSave(a.db,a.id,()=>s.undoChangeKind(undo));
  target.receive(source.captureDirty());
  assert.equal(target.apply(a.id).status,'applied');
  const reverse=a.sync();
  assert.equal(b.sync(reverse.events).needsDocumentCheck,false);
  assert.equal(b.sync().events.length,3);
  assert.deepEqual(b.raw(),original.raw);
  assert.deepEqual(b.sync(moved.events).applied,[]);
});

test('篡改、跨卡、超量及落盘失败不能部分写入',async t=>{
  const [a,b]=await pair(t);
  a.write([mark('p'),mark('q')]);
  const first=a.sync().events;
  for(const patch of [{card:'other'},{value:mark('p','fake')},{parent:'0'.repeat(64)}]){
    assert.throws(()=>b.sync([first[1],{...first[0],...patch}]));
    assert.equal(b.raw(),null);
  }
  assert.throws(()=>b.sync(Array(2049).fill(first[0])));
  b.db.query("CREATE TEMP TRIGGER fail BEFORE INSERT ON settings WHEN NEW.key GLOB 'syncPointHistoryV1:*' BEGIN SELECT RAISE(ABORT,'history failed'); END").run();
  assert.throws(()=>b.sync(first),/history failed/);
  assert.equal(b.raw(),null);
  b.reopen();
  assert.deepEqual(b.sync(first).applied,['p','q']);
  assert.deepEqual(b.raw(),a.raw());
});

test('编辑保护只存历史，重复补发不覆盖编辑中的改名或删除',async t=>{
  const [a,b]=await pair(t);
  a.write([mark('x')]);
  const base=a.send({});
  assert.equal(base.next,null);
  assert.deepEqual(b.receive(base),{applied:1,deferred:0,conflicts:0,changedIds:[b.id]});
  a.write([mark('x','new'),mark('y')]);
  const delta=a.send({});
  const held=b.receive({...delta,protectedIds:[b.id]});
  assert.deepEqual(held,{applied:0,deferred:2,conflicts:0,changedIds:[]});
  assert.deepEqual(b.raw(),[mark('x')]);
  assert.equal(b.send({protectedIds:[b.id]}).items[0].events.length,3);
  assert.deepEqual(b.raw(),[mark('x')]);
  b.reopen();
  withReadingPointSave(b.db,b.id,()=>undefined,{revision:b.proof().revision,before:b.raw(),value:[]});
  assert.deepEqual(b.receive(delta),{applied:1,deferred:0,conflicts:1,changedIds:[b.id]});
  assert.deepEqual(b.raw(),[mark('y')]);
  assert.deepEqual(b.receive(delta),{applied:0,deferred:0,conflicts:1,changedIds:[]});
  const response=b.send({});
  assert.equal(a.receive(response).conflicts,1);
  assert.equal(a.raw()[0].name,'new');
});

test('分页按 UTF-8 字节和卡数限制，墓碑可单独导出，坏页回滚',async t=>{
  const [a,b]=await pair(t);
  a.write([mark('x')]);
  a.send({});
  a.write([]);
  a.send({});
  a.db.query('DELETE FROM settings WHERE key=?').run(a.key);
  const ids=[a.id];
  const parentId=a.db.getNode(a.id).parentId;
  const large=Array.from({length:100},(_,i)=>mark('p'+i,'读'.repeat(120)));
  for(let i=0;i<70;i++){
    const card=a.db.create({parentId,kind:'cloze',title:'test',content:'front',answer:'answer'}).node.id;
    ids.push(card);
    a.db.setSetting('cardReadingPoints:'+card,i<24?large:[mark('x')]);
  }
  let after=null,seen=[],pages=0,bySize=false;
  do{
    const page=a.send({after});
    assert.ok(Buffer.byteLength(JSON.stringify(page))<=1280*1024);
    assert.ok(page.items.length>0&&page.items.length<=64);
    if(page.next!==null){
      assert.equal(page.next,page.items.at(-1).id);
      if(page.items.length<64)bySize=true;
    }
    for(const item of page.items) {
      if(item.id===a.id) assert.equal(item.events.at(-1).value,null);
      seen.push(item.id);
    }
    after=page.next;
    pages++;
  }while(after!==null&&pages<10);
  assert.ok(bySize);
  assert.deepEqual(seen,ids.sort());
  assert.deepEqual(a.send({after:seen.at(-1)}),{items:[],next:null});
  const good=a.send({}).items[0];
  assert.throws(()=>b.receive({items:[good,good]}));
  assert.equal(b.db.getSetting('syncPointHistoryV1:'+good.id),null);
  assert.throws(()=>b.receive({items:[good,{id:'zzzz',events:good.events}]}));
  assert.equal(b.db.getSetting('syncPointHistoryV1:'+good.id),null);
});

test('无关正文反复编辑不追加点事件，文档错配延迟，更新正文后重发只写一次',async t=>{
  const [a,b]=await pair(t);
  a.write([mark('x')]);
  const original=a.send({}).items[0].events[0];
  for(let i=0;i<25;i++) {
    const node=a.db.getNode(a.id);
    withReadingPointSave(a.db,a.id,()=>a.db.save({
      id:a.id,revision:node.revision,content:node.content+i,answer:node.answer,
    }));
  }
  const page=a.send({});
  const events=page.items[0].events;
  assert.equal(events.length,1);
  assert.equal(events[0].event,original.event);
  assert.ok(events[0].binding);
  const bad=structuredClone(page);
  bad.items[0].events[0].binding.document=original.document;
  assert.throws(()=>b.receive(bad));
  assert.deepEqual(b.receive(page),{applied:0,deferred:1,conflicts:0,changedIds:[]});
  assert.equal(b.raw(),null);
  b.reopen();
  const target=new ContentJournal(b.db);
  target.receive(new ContentJournal(a.db).captureDirty());
  assert.equal(target.apply(a.id).status,'applied');
  assert.equal(b.receive(page).applied,1);
  assert.equal(b.receive(page).applied,0);
  assert.deepEqual(a.raw(),b.raw());
});

test('历史超限拒绝整次保存，旧正文、阅读点、历史都不变',async t=>{
  const [a]=await pair(t);
  const key='syncPointHistoryV1:'+a.id;
  const list=n=>Array.from({length:160},(_,i)=>mark(String(i),'长'.repeat(115)+n));
  let failed=false;
  for(let n=0;n<20;n++){
    const prior=a.proof(), history=a.db.getSetting(key);
    try {
      withReadingPointSave(a.db,a.id,()=>a.db.save({
        id:a.id,revision:prior.revision,content:'updated-'+n,answer:'answer',
      }),{revision:prior.revision,before:prior.raw,value:list(n)});
    } catch(error) {
      assert.match(error.message,/历史超过限制|history/i);
      assert.deepEqual(a.proof(),prior);
      assert.deepEqual(a.db.getSetting(key),history);
      assert.equal(a.db.getNode(a.id).content,'updated-'+(n-1));
      failed=true;
      break;
    }
  }
  assert.ok(failed);
});

for (const mode of ['shift','delete','conflict']) test('正文先到时按同一点前驱核对后再提交 '+mode,async t=>{
  const [a,b]=await pair(t);
  const front={...mark('q'),section:'question'};
  a.write([front,mark('x')]);
  b.receive(a.send({}));
  const source=new ContentJournal(a.db),target=new ContentJournal(b.db);
  const old=a.proof();
  const answer=mode==='shift'?'--answer':'';
  const value=[front];
  if(mode==='shift')value.push({...mark('x'),ranges:[{start:2,end:4},{start:6,end:7}]});
  withReadingPointSave(a.db,a.id,()=>a.db.save({id:a.id,revision:old.revision,content:'front',answer}),
    {before:old.raw,revision:old.revision,value});
  target.receive(source.captureDirty());
  assert.equal(target.apply(a.id).reason,'structure');
  assert.equal(b.db.getNode(b.id).answer,'answer');
  const page=a.send({});
  assert.equal(b.receive(page).deferred,1);
  if(mode==='conflict') {
    const current=b.proof();
    const updated=[front,mark('x','local rename')];
    withReadingPointSave(b.db,b.id,()=>undefined,{before:current.raw,revision:current.revision,value:updated});
    assert.equal(target.apply(a.id).reason,'structure');
    assert.equal(b.receive(page).conflicts,1);
    assert.deepEqual(b.raw(),updated);
    assert.equal(b.db.getNode(b.id).answer,'answer');
    return;
  }
  assert.equal(target.apply(a.id).status,'applied');
  assert.equal(b.db.getNode(b.id).answer,answer);
  assert.deepEqual(b.raw(),value);
  b.reopen();
  assert.deepEqual(b.receive(page),{applied:0,deferred:0,conflicts:0,changedIds:[]});
  assert.deepEqual(b.raw(),value);
});

test('主动客户端阅读点按已认证的正文通道提交，重复重连与错误页保护原值',async t=>{
  const {createSyncHttpServer,createSyncRequestVerifier,syncPeerPost}=require('../dist/storage-test.cjs');
  const [a,b]=await pair(t);
  const secret='isolated-points';
  const verify=createSyncRequestVerifier(':memory:');
  const calls=[];
  let changes=0;
  const deps={
    contentSync:true,passphrase:()=>secret,verify,waitForDatabase:async()=>{},
    getVersion:()=>'test',deviceId:'desktop',onError:()=>{},
    stateChanged(){changes++},
    async call(action,body){
      if(action==='syncPointsExport')return b.send(body);
      if(action==='syncPointsReceive'){calls.push(body);return b.receive(body)}
      throw Error(action);
    }
  };
  const server=createSyncHttpServer(deps);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));verify.close()});
  const address='127.0.0.1:'+server.address().port;
  const post=syncPeerPost(address,secret), push='/sync/content/points/push';
  assert.equal((await post('/sync/ping',{})).readingPointsPush,1);
  a.write([mark('p')]);
  const item={id:a.id,events:a.sync().events};
  const page={items:[item]};
  await assert.rejects(syncPeerPost(address,'wrong')(push,page));
  deps.contentSync=false;
  await assert.rejects(post(push,page));
  assert.equal((await post('/sync/ping',{})).readingPointsPush,undefined);
  deps.contentSync=true;
  for(const items of [null,[],[item,item],[{...item,events:[]}],[{...item,id:'x x'}],
    [{...item,events:['文'.repeat(440000)]}],Array.from({length:65},(_,i)=>({...item,id:String(i+100)}))])
    await assert.rejects(post(push,{items}));
  assert.equal(calls.length,0);
  const bad={...item,id:'zzzz',events:[{...item.events[0],event:'bad'}]};
  await assert.rejects(post(push,{items:[item,bad].sort((x,y)=>x.id<y.id?-1:1)}));
  assert.equal(b.raw(),null);
  assert.equal(changes,0);
  const receipt=await post(push,{...page,protectedIds:[a.id]});
  assert.deepEqual(calls.at(-1),page);
  assert.deepEqual(receipt,{applied:1,deferred:0,conflicts:0,changedIds:[a.id]});
  assert.equal(changes,1);
  b.reopen();
  assert.equal((await post(push,page)).applied,0);
  assert.deepEqual(b.raw(),a.raw());
  assert.deepEqual((await post('/sync/content/points',{after:null})).items,page.items);
  a.write([]);
  const removal={items:[{id:a.id,events:a.sync().events}]};
  assert.equal((await post(push,removal)).applied,1);
  assert.equal((await post(push,page)).applied,0);
  assert.deepEqual(b.raw(),[]);
});
