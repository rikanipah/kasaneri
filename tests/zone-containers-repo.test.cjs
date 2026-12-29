const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {Worker}=require('node:worker_threads');
const {DatabaseClient,Repository,StudyService}=require('../dist/storage-test.cjs');

const REVIEW_DEFAULT='review-deck:default';
const SYSTEM_DEFAULT='system-folder:default';

function temporaryRoot(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'kasaneri-zones-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  return root;
}

function add(db,parentId,kind,title=kind){
  return db.create({parentId,kind,title,content:'示例正文',answer:kind==='cloze'?'示例答案':''}).node;
}

test('new, converted and synced cards register in the matching zone and keep existing assignments',async t=>{
  const db=new Repository(path.join(temporaryRoot(t),'library'));
  try{
    const study=await StudyService.create(db);
    const folder=add(db,null,'folder');
    const topic=add(db,folder.id,'topic');
    const material=add(db,topic.id,'material');
    const cloze=add(db,material.id,'cloze');
    study.register(cloze.id);
    assert.equal(db.zones.path('system',material.id).at(-1).parentId,SYSTEM_DEFAULT);
    assert.equal(db.zones.path('review',cloze.id).at(-1).parentId,REVIEW_DEFAULT);
    assert.equal(db.getNode(material.id).parentId,topic.id);
    assert.equal(db.getNode(cloze.id).parentId,material.id);

    const deck=db.zones.createContainer('review','分组');
    study.register(cloze.id,deck);
    study.register(cloze.id);
    assert.equal(db.zones.path('review',cloze.id).at(-1).parentId,deck);
    assert.throws(()=>study.register(cloze.id,SYSTEM_DEFAULT),/目标位置不存在/);

    const converted=add(db,topic.id,'topic');
    study.changeKind(converted.id,'material');
    assert.equal(db.zones.path('system',converted.id).at(-1).parentId,SYSTEM_DEFAULT);
    const systemFolder=db.zones.createContainer('system','分类');
    db.zones.moveCards('system',[material.id],systemFolder);

    const remote={...material,id:'remote-material',position:50};
    db.transaction(()=>db.writeSyncedNode(remote,null));
    assert.equal(db.zones.path('system',remote.id).at(-1).parentId,SYSTEM_DEFAULT);
    const remoteTopic=add(db,topic.id,'topic','同步改类');
    db.transaction(()=>db.writeSyncedNode({...remoteTopic,kind:'material'},remoteTopic));
    assert.equal(db.zones.path('system',remoteTopic.id).at(-1).parentId,SYSTEM_DEFAULT);
    db.transaction(()=>db.writeSyncedNode({...material,title:'同步改名'},db.getNode(material.id)));
    assert.equal(db.zones.path('system',material.id).at(-1).parentId,systemFolder);
    assert.equal(db.getNode(material.id).folderId,folder.id);
  }finally{db.close();}
});

test('both zone trees page containers before flat cards and delete branches without moving directory cards',async t=>{
  const db=new Repository(path.join(temporaryRoot(t),'library'));
  try{
    const study=await StudyService.create(db);
    const folder=add(db,null,'folder');
    const topic=add(db,folder.id,'topic');
    const extract=add(db,topic.id,'material');
    const extractChild=add(db,extract.id,'material');
    const testCard=add(db,extract.id,'cloze');
    const testChild=add(db,testCard.id,'cloze');
    study.register(testCard.id);
    study.register(testChild.id);

    for(const [zone,defaultId,first,second] of [
      ['review',REVIEW_DEFAULT,testCard,testChild],
      ['system',SYSTEM_DEFAULT,extract,extractChild],
    ]){
      const zones=db.zones;
      const parent=zones.createContainer(zone,'父容器');
      const child=zones.createContainer(zone,'子容器',parent);
      const sibling=zones.createContainer(zone,'同级容器');
      assert.deepEqual(zones.children(zone).items.map(row=>row.id),[defaultId,parent,sibling]);
      zones.moveContainer(zone,sibling,null,parent,false);
      assert.deepEqual(zones.children(zone).items.map(row=>row.id),[defaultId,sibling,parent]);
      assert.throws(()=>zones.moveContainer(zone,parent,child),/自己的下级/);
      assert.throws(()=>zones.moveContainer(zone,defaultId,parent),/默认容器/);
      assert.throws(()=>zones.removeContainer(zone,defaultId),/默认容器/);
      assert.throws(()=>zones.createContainer(zone,'跨区',zone==='review'?SYSTEM_DEFAULT:REVIEW_DEFAULT),/目标位置不存在/);
      const defaultTitle=zones.path(zone,defaultId)[0].title;
      assert.throws(()=>zones.renameContainer(zone,defaultId,'重命名默认'),/默认容器不能重命名/);
      assert.equal(zones.path(zone,defaultId)[0].title,defaultTitle);

      assert.throws(()=>zones.moveCards(zone,[first.id,topic.id],parent),/卡片不存在/);
      assert.equal(zones.path(zone,first.id).at(-1).parentId,defaultId);
      zones.moveCards(zone,[first.id],parent);
      zones.moveCards(zone,[second.id],parent,first.id,false);
      const expectedCards=zone==='review'?[first.id,second.id]:[second.id,first.id];
      let cursor=null;
      const ids=[];
      do{
        const page=zones.children(zone,parent,cursor,1);
        assert.equal(page.items.length,1);
        ids.push(page.items[0].id);
        if(page.items[0].kind!=='folder'){
          assert.equal(page.items[0].parentId,parent);
          assert.equal(page.items[0].hasChildren,false);
        }
        cursor=page.cursor;
      }while(cursor);
      assert.deepEqual(ids,[child,...expectedCards]);
      assert.deepEqual(zones.branches(zone).find(branch=>branch.parentId===parent).items.map(row=>row.id),ids);
      assert.deepEqual(zones.children(zone,first.id).items,[]);
      zones.moveCards(zone,[second.id],child);
      assert.deepEqual(zones.path(zone,second.id).map(row=>row.id),[parent,child,second.id]);
      assert.equal(zones.path(zone,child)[1].hasChildren,true);

      if(zone==='review'){
        for(const id of [parent,child,sibling])db.query("INSERT INTO deck_settings VALUES(?,'{}',?)").run(id,1);
      }else{
        assert.deepEqual(zones.systemFolderCounts(),{[defaultId]:0,[parent]:2,[child]:1,[sibling]:0});
      }

      const directory=()=>db.query('SELECT id,parent_id,folder_id,position FROM nodes ORDER BY id').all();
      const before=directory();
      const single=zones.removeContainer(zone,parent,false,true);
      assert.deepEqual(single.promoted,[child]);
      assert.deepEqual(directory(),before);
      assert.equal(zones.path(zone,first.id).at(-1).parentId,defaultId);
      assert.deepEqual(zones.path(zone,second.id).map(x=>x.id),[child,second.id]);
      if(zone==='review')assert.ok(db.query('SELECT folder_id FROM deck_settings WHERE folder_id=?').get(child));
      zones.restoreContainer(zone,single);
      assert.deepEqual(zones.path(zone,second.id).map(x=>x.id),[parent,child,second.id]);
      assert.equal(zones.path(zone,first.id).at(-1).parentId,parent);
      zones.removeContainer(zone,parent);
      assert.deepEqual(directory(),before);
      assert.deepEqual(zones.listContainers(zone).map(row=>row.id),[defaultId,sibling]);
      const table=zone==='review'?'review_decks':'system_folders';
      const deleted=db.query(`SELECT deleted_at FROM ${table} WHERE id IN (?,?)`).all(parent,child);
      assert.equal(deleted.length,2);
      assert.ok(deleted.every(row=>row.deleted_at>0));
      assert.equal(zones.path(zone,first.id).at(-1).parentId,defaultId);
      assert.equal(zones.path(zone,second.id).at(-1).parentId,defaultId);
      if(zone==='review'){
        assert.deepEqual(db.query('SELECT folder_id FROM deck_settings').all().map(row=>row.folder_id),[sibling]);
      }else assert.deepEqual(zones.systemFolderCounts(),{[defaultId]:2,[sibling]:0});
    }
  }finally{db.close();}
});

test('zone actions route through the worker, restore removed containers and reject malformed requests',{timeout:10000},async t=>{
  const root=temporaryRoot(t);
  const worker=new Worker(path.join(__dirname,'../dist/worker.cjs'),{workerData:{libraryDir:path.join(root,'library')}});
  const client=new DatabaseClient(worker,()=>{});
  try{
    await client.ready;
    const request=(action,payload={})=>client.request(action,{zone:'system',...payload});
    const folder=(await client.request('create',{kind:'folder',title:'目录'})).node;
    const card=(await client.request('create',{kind:'material',parentId:folder.id,title:'提取'})).node;
    const cloze=(await client.request('create',{kind:'cloze',parentId:card.id,title:'检测'})).node;
    assert.equal((await request('zonePath',{zone:'review',id:cloze.id})).at(-1).parentId,REVIEW_DEFAULT);
    assert.equal((await request('zonePath',{id:card.id})).at(-1).parentId,SYSTEM_DEFAULT);
    const first=await request('zoneCreateContainer',{title:'第一层'});
    const second=await request('zoneCreateContainer',{parentId:first,title:'第二层'});
    const extract=(await request('create',{kind:'material',parentId:folder.id,systemFolderId:first})).node;
    assert.equal((await request('zonePath',{id:extract.id})).at(-1).parentId,first);
    assert.equal(extract.parentId,folder.id);
    await assert.rejects(request('create',{kind:'cloze',parentId:folder.id,systemFolderId:first}));
    const count=async()=> (await request('zoneChildren',{parentId:SYSTEM_DEFAULT})).items.length;
    const before=await count();
    await assert.rejects(request('create',{kind:'material',parentId:folder.id,systemFolderId:'missing'}));
    assert.equal(await count(),before);
    await request('zoneRenameContainer',{id:second,title:'改名'});
    await request('zoneMoveContainer',{id:second,parentId:null});
    assert.equal(await request('zoneMoveCards',{cardIds:[card.id],containerId:second,peerId:null,after:false}),undefined);
    assert.ok((await request('zoneContainers')).some(row=>row.id===second&&row.title==='改名'));
    assert.deepEqual((await request('zoneChildren',{parentId:second})).items.map(row=>row.id),[card.id]);
    assert.ok((await request('zoneBranches')).some(branch=>branch.parentId===second));
    assert.equal((await client.request('systemFolderCounts'))[second],1);
    const snapshot=await request('zoneRemoveContainer',{id:second});
    assert.equal((await request('zonePath',{id:card.id})).at(-1).parentId,SYSTEM_DEFAULT);
    assert.equal((await client.request('get',{id:card.id})).parentId,folder.id);
    assert.equal(await request('zoneRestoreContainer',{snapshot}),undefined);
    assert.equal((await request('zonePath',{id:card.id})).at(-1).parentId,second);
    assert.deepEqual((await request('zoneChildren',{parentId:second})).items.map(row=>row.id),[card.id]);
    await assert.rejects(request('zoneContainers',{zone:'other'}),/无效请求/);
    await assert.rejects(request('zoneChildren',{cursor:{id:card.id,position:'1'}}),/无效请求/);
    await assert.rejects(request('zoneMoveCards',{cardIds:[false],containerId:first}),/无效请求/);
    await assert.rejects(request('zoneMoveCards',{ids:[card.id],containerId:first,position:1}),/无效请求/);
    await assert.rejects(request('zoneMoveCards',{cardIds:[card.id],containerId:first,after:1}),/无效请求/);
    await assert.rejects(request('zoneRestoreContainer',{}),/无效请求/);
    assert.equal((await request('zonePath',{id:card.id})).at(-1).parentId,second);
  }finally{await client.close();}
});

test('review tree branch continuations preserve order, visibility and legacy worker limits',async t=>{
  const libraryDir=path.join(temporaryRoot(t),'library');
  const db=new Repository(libraryDir);
  const parentId=REVIEW_DEFAULT;
  const ids=Array.from({length:2300},(_,i)=>'card-'+String(i).padStart(4,'0'));
  const expected=[];
  try{
    await StudyService.create(db);
    const folder=add(db,null,'folder');
    expected.push(db.zones.createContainer('review','first',parentId),db.zones.createContainer('review','second',parentId));
    const now=Date.now(),iso=new Date(now).toISOString();
    db.transaction(()=>{
      const node=db.query("INSERT INTO nodes(id,parent_id,kind,title,content,answer,position,revision,metadata,created_at,updated_at,folder_id,study_ready,push_ready,priority) VALUES(?,?,'cloze',?,'Q','A',0,1,'{}',?,?,?,1,1,NULL)");
      const review=db.query("INSERT INTO review_cards(node_id,algorithm,algorithm_version,state,due_at,enabled,revision,updated_at,stage,buried_until,learning_step,day_learning,review_deck_id,reps,lapses,scheduled_days,stability,difficulty,last_review_at) VALUES(?,'fsrs','ts-fsrs/6.0.0:FSRS-6','{}',?,1,1,?,2,0,0,0,?,2,0,10,4,5,?)");
      for(const id of [...ids].reverse()){
        node.run(id,folder.id,id,iso,iso,folder.id);
        review.run(id,now,now,parentId,now-10000);
      }
      db.query("INSERT INTO node_tags(node_id,tag) VALUES(?,'hold')").run(ids[248]);
    });
    expected.push(...ids.filter(id=>id!==ids[248]));
  }finally{db.close();}
  const worker=new Worker(path.join(__dirname,'../dist/worker.cjs'),{workerData:{libraryDir}});
  const client=new DatabaseClient(worker,()=>{});
  try{
    await client.ready;
    const page=(cursor,limit,reviewTreeContinuation)=>client.request('zoneChildren',{zone:'review',parentId,cursor,limit,reviewTreeContinuation});
    const first=await page(null,9999,true);
    assert.equal(first.items.length,250);
    assert.equal((await page(first.cursor,2048)).items.length,250);
    assert.equal((await page(first.cursor,2048,1)).items.length,250);
    assert.equal((await page(first.cursor,17,true)).items.length,17);
    const second=await page(first.cursor,9999,true);
    assert.equal(second.items.length,2048);
    const tail=await page(second.cursor,2048,true);
    assert.equal(tail.items.length,3);
    assert.equal(tail.cursor,null);
    assert.deepEqual([...first.items,...second.items,...tail.items].map(row=>row.id),expected);
    const exact=await page({position:0,id:expected[252]},2048,true);
    assert.equal(exact.cursor,null);
    assert.deepEqual(exact.items.map(row=>row.id),expected.slice(253));
  }finally{await client.close();}
});

test('复习树大续页按 UTF-16 标题预算分页，超长首行及末行不截断、不空翻', async t => {
  const db = new Repository(path.join(temporaryRoot(t), 'library'));
  try {
    await StudyService.create(db);
    const unit = 1024 * 1024;
    const titles = ['首条', '甲'.repeat(unit), '📖'.repeat(unit / 2), '乙', '丙'.repeat(2 * unit + 1), '尾'];
    const insert = db.query('INSERT INTO review_decks(id,parent_id,title,position,created_at,updated_at) VALUES(?,?,?,?,1,1)');
    const ids = titles.map((title, i) => {
      const id = 'review-deck:long-' + i;
      insert.run(id, REVIEW_DEFAULT, title, i);
      return id;
    });
    const page = (cursor, limit = 2048, large = true) =>
      db.zones.children('review', REVIEW_DEFAULT, cursor, limit, large);
    const first = page(null, 1);
    assert.deepEqual(first.cursor, { position: 0, id: ids[0] });
    const large = page(first.cursor);
    assert.deepEqual(large.items.map(row => row.id), ids.slice(1, 3));
    assert.deepEqual(large.cursor, { position: 2, id: ids[2] });
    const small = page(large.cursor);
    assert.deepEqual(small.cursor, { position: 3, id: ids[3] });
    const single = page(small.cursor);
    assert.deepEqual(single.cursor, { position: 4, id: ids[4] });
    const last = page(single.cursor);
    assert.equal(last.cursor, null);
    const rows = [first, large, small, single, last].flatMap(part => part.items);
    assert.deepEqual(rows.map(row => row.id), ids);
    assert.ok(rows.every((row, i) => row.title === titles[i]));
    assert.equal(page(first.cursor, 250).items.length, 5);
    assert.equal(page(first.cursor, 2048, false).items.length, 5);
    db.query('DELETE FROM review_decks WHERE id=?').run(ids[5]);
    const oversizedLast = page(small.cursor);
    assert.equal(oversizedLast.cursor, null);
    assert.equal(oversizedLast.items.length, 1);
    assert.ok(oversizedLast.items[0].title === titles[4]);
  } finally {
    db.close();
  }
});
