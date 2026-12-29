const assert=require('node:assert/strict');
const {fork}=require('node:child_process');
const {once}=require('node:events');
const {mkdtempSync,mkdirSync,writeFileSync,readFileSync,readdirSync}=require('node:fs'),os=require('node:os');
const {join,resolve}=require('node:path');
const {test}=require('node:test');
const {Worker}=require('node:worker_threads');
const {Repository,importAsset,createSyncHttpServer,createSyncRequestVerifier,pullContentVersions,syncPeerPost,syncToken}=require('../dist/storage-test.cjs');

const secret='isolated-content-sync';
const deck={id:'10',parentId:null,sourceId:null,kind:'folder',title:'目录',content:'',answer:'',anchor:null,position:0};
const card=id=>({...deck,id,parentId:deck.id,kind:'topic',title:'原卡',content:'正文',position:Number(id)});

async function startWorker(libraryDir){
  const worker=new Worker(resolve(__dirname,'../dist/worker.cjs'),{workerData:{libraryDir,contentSync:true}});
  const [started]=await once(worker,'message');
  assert.equal(started.ready,true,started.fatal);
  let sequence=0;
  const pending=new Map();
  worker.on('message',message=>{
    const request=pending.get(message.id);
    if(!request)return;
    pending.delete(message.id);
    if(message.error)request.reject(Error(message.error));
    else request.resolve(message.result);
  });
  return {worker,call:(action,payload)=>new Promise((resolve,reject)=>{
    const id=++sequence;
    pending.set(id,{resolve,reject});
    worker.postMessage({id,action,payload});
  })};
}

async function startPeer(libraryDir,assetId){
  const {call}=await startWorker(libraryDir);
  await call('syncContentList',{after:null});
  await call('rename',{id:'20',title:'对端更新'});
  const node=await call('get',{id:'20'});
  await call('save',{id:node.id,revision:node.revision,content:'正文\n![[asset:'+assetId+'|400]]',answer:''});
  await call('rename',{id:'30',title:'对端冲突版本'});
  const server=createSyncHttpServer({
    contentSync:true,passphrase:()=>secret,verify:createSyncRequestVerifier(':memory:'),waitForDatabase:async()=>{},call,
    getVersion:()=> 'test',getBuild:()=>({commit:'a'.repeat(40),digest:'b'.repeat(64),schema:30}),deviceId:'peer',async promoteLegacyDecisions(){},async writeConflicts(){},
    onError(error){console.error(error);},
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  process.send({port:server.address().port});
}

const summary = async (...args) => {
  const { waiting, ...rest } = await pullContentVersions(...args);
  return rest;
};

if(process.argv[2]==='--peer'){
  startPeer(process.argv[3],process.argv[4]).catch(error=>{console.error(error);process.exit(1);});
}else{
  const coreSummary=r=>({received:r.received,applied:r.applied,merged:r.merged,attachments:r.attachments,conflicts:r.conflicts,structureConflicts:r.structureConflicts,pending:r.pending});
test('内容增量分页拒绝异常续页并保留已确认水位',async()=>{
    const id='a'.repeat(64),indexId='generation';
    const valid={indexId,entries:[{id,seq:9}],lastSeq:9,more:true};
    const invalidPages=[
      {entries:[],lastSeq:9,more:true},
      {entries:[{id,seq:11}],lastSeq:9,more:true},
      {entries:[{id,seq:11}],lastSeq:8,more:false},
      {entries:[{id,seq:11}],lastSeq:12,more:false},
      {entries:[],lastSeq:10,more:false},
      {entries:[],lastSeq:9,more:'false'},
      {indexId:'new-generation',entries:[],lastSeq:9,more:false},
    ];
    for(const invalid of invalidPages){
      const requests=[];
      const saved=[];
      const post=async(path,payload)=>{
        assert.equal(path,'/sync/content/ids');
        requests.push(payload.since);
        assert.ok(requests.length<=3,'异常分页必须结束');
        if(requests.length===1)return {indexId};
        if(requests.length===2)return valid;
        return {indexId,...invalid};
      };
      const call=async(action,payload)=>{
        if(action==='syncContentPeerSeq')return 4;
        if(action==='syncContentMissing')return [];
        assert.equal(action,'syncContentPeerSeqSave');
        saved.push(payload.seq);
      };
      await assert.rejects(pullContentVersions(post,call,false,'peer','local'),/分页无效|索引已重建/);
      assert.deepEqual(requests,[Number.MAX_SAFE_INTEGER,4,9]);
      assert.deepEqual(saved,[9]);
    }
  });

  test('内容版本入库、水位保存及回执确认后中断均能重启写回',{timeout:30000},async(t)=>{
    const directory=mkdtempSync(join(os.tmpdir(),'content-resume-http-'));
    t.after(()=>require('node:fs').rmSync(directory,{recursive:true,force:true}));
    const remoteDir=join(directory,'remote');
    const originalFile=join(directory,'sample.mp3');
    const assetBytes=Buffer.alloc(128,42);
    writeFileSync(originalFile,assetBytes);
    const remoteDb=new Repository(remoteDir);
    let asset;
    try{
      remoteDb.importData([deck,card('20'),card('30')],'fixture');
      asset=importAsset(remoteDb,originalFile);
    }finally{remoteDb.close();}

    const peer=fork(__filename,['--peer',remoteDir,asset.id],{execArgv:[]});
    const exited=once(peer,'exit');
    try{
      const {port}=await Promise.race([
        once(peer,'message').then(([message])=>message),
        exited.then(([code])=>{throw Error('对端提前退出 '+code);}),
      ]);
      const post=syncPeerPost('127.0.0.1:'+port,secret);
      const {deviceId}=await post('/sync/ping',{});
      for(const [index,phase] of ['syncContentReceive','syncContentPeerSeqSave','/sync/content/ack'].entries()){
        const localDir=join(directory,'local-'+index);
        const localDb=new Repository(localDir);
        try{localDb.importData([deck,card('20'),card('30')],'fixture');}
        finally{localDb.close();}
        const receiver='receiver-'+index;
        const initial=await startWorker(localDir);
        try{
          await initial.call('syncContentList',{after:null});
          const interruptAfter=async(operation,result)=>{
            if(operation===phase)throw Error('interrupted after '+phase);
            return result;
          };
          await assert.rejects(pullContentVersions(
            async(path,payload)=>interruptAfter(path,await post(path,payload)),
            async(action,payload)=>interruptAfter(action,await initial.call(action,payload)),
            true,deviceId,receiver,
          ),/interrupted after/);
          assert.equal((await initial.call('get',{id:'20'})).title,phase==='/sync/content/ack'?'对端更新':'原卡');
        }finally{await initial.worker.terminate();}

        const resumed=await startWorker(localDir);
        try{
          let firstSince;
          const resumedPost=async(path,payload)=>{
            if(path==='/sync/content/ids'&&payload.since!==Number.MAX_SAFE_INTEGER)firstSince??=payload.since;
            return post(path,payload);
          };
          const result=await summary(resumedPost,resumed.call,true,deviceId,receiver);
          assert.equal(firstSince===0,phase==='syncContentReceive',phase);
          assert.deepEqual(coreSummary(result),phase==='/sync/content/ack'
            ?{received:0,applied:0,merged:0,attachments:0,conflicts:0,structureConflicts:0,pending:0}
            :{received:0,applied:2,merged:0,attachments:1,conflicts:0,structureConflicts:0,pending:0},phase);
          assert.equal((await resumed.call('get',{id:'20'})).title,'对端更新');
          assert.equal((await resumed.call('get',{id:'30'})).title,'对端冲突版本');
          const saved=await resumed.call('asset',{id:asset.id});
          assert.deepEqual(readFileSync(join(localDir,'assets',saved.relativePath)),assetBytes);
          assert.deepEqual(coreSummary(await summary(post,resumed.call,true,deviceId,receiver)),
            {received:0,applied:0,merged:0,attachments:0,conflicts:0,structureConflicts:0,pending:0},phase);
        }finally{await resumed.worker.terminate();}
      }
    }finally{
      peer.kill();
      await exited;
    }
  });


  test('双库签名同步对账内容、关联树、三区归属和复习记录',{timeout:15000},async(t)=>{
    const directory=mkdtempSync(join(os.tmpdir(),'dual-content-sync-'));
    const peers=[];
    t.after(async()=>{
      for(const {server,worker} of peers){
        const closed=new Promise(resolve=>server.close(resolve));
        server.closeAllConnections();
        await closed;
        await worker.terminate();
      }
      require('node:fs').rmSync(directory,{recursive:true,force:true});
    });
    const open=async id=>{
      const path=join(directory,id);
      const db=new Repository(path);
      try{
        db.importData([deck,card('20'),{...card('30'),kind:'cloze',answer:'答案'}],'fixture');
      }finally{db.close();}
      const {worker,call}=await startWorker(path);
      const server=createSyncHttpServer({
        contentSync:true,passphrase:()=>secret,verify:createSyncRequestVerifier(':memory:'),waitForDatabase:async()=>{},call,
        getVersion:()=> 'test',deviceId:id,async promoteLegacyDecisions(){},async writeConflicts(){},
        onError(error){console.error(error);},
      });
      peers.push({server,worker});
      server.listen(0,'127.0.0.1');
      await once(server,'listening');
      await call('syncContentList',{after:null});
      return {id,path,call,post:syncPeerPost('127.0.0.1:'+server.address().port,secret)};
    };
    const a=await open('left'),b=await open('right');
    await a.call('rename',{id:'20',title:'左端正文'});
    await b.call('rename',{id:'20',title:'右端正文'});
    assert.equal(await a.call('addRelatedCard',{id:'20',targetId:'30',relation:'child'}),true);
    const containerId=await b.call('zoneCreateContainer',{zone:'review',title:'双库牌组'});
    await b.call('zoneMoveCards',{zone:'review',cardIds:['30'],containerId});
    await b.call('setStudyEnabled',{id:'30',enabled:true});
    const session=await b.call('reviewStart',{folderId:containerId,mode:'cards'});
    assert.equal(session.item?.id,'30');
    await b.call('reviewGrade',{sessionId:session.sessionId,token:session.item.token,revision:session.item.revision,rating:4});

    const pull=async(local,remote,acknowledge=true)=>{
      const content=await pullContentVersions(remote.post,local.call,true,remote.id,acknowledge?local.id:undefined);
      const request={studyChanges:1,eventReceipts:1};
      const own=await local.call('syncIdsAll',request);
      const index=await remote.post('/sync/ids',request);
      const known=new Set([...own.ids,...own.retiredIds]);
      const ids=index.ids.filter(id=>!known.has(id));
      if(ids.length){
        const {ops}=await remote.post('/sync/fetch',{ids});
        assert.equal(ops.length,ids.length);
        const result=await local.call('syncApplyOps',{ops});
        assert.deepEqual(result.conflicts,[]);
        assert.equal(result.applied,ops.length);
      }
      return {...content,operations:ids.length};
    };
    for(const [local,remote] of [[a,b],[b,a]]){
      const result=await pull(local,remote,false);
      assert.equal(result.conflicts,1);
      assert.ok(result.operations>0);
    }
    const [conflict]=await a.call('syncContentConflicts');
    const chosen=conflict.versions.find(version=>version.value.title==='右端正文');
    assert.equal((await a.call('syncChooseContent',{nodeId:'20',heads:conflict.versions.map(version=>version.id),selected:chosen.id})).status,'applied');
    assert.equal((await pull(b,a)).conflicts,0);

    const snapshot=peer=>{
      const db=new Repository(peer.path);
      try{
        const get=sql=>db.query(sql).all();
        return {
          nodes:get("SELECT id,parent_id,source_id,title FROM nodes WHERE id IN ('20','30') ORDER BY id"),
          versions:get("SELECT node_id,version_id FROM sync_content_local WHERE node_id IN ('20','30') ORDER BY node_id"),
          reviews:get("SELECT event_id,node_id,rating FROM review_log ORDER BY event_id"),
          relations:get("SELECT * FROM card_relations"),
        };
      }finally{db.close();}
    };
    const left=snapshot(a);
    assert.equal(left.nodes[0].title,'右端正文');
    assert.equal(left.reviews.length,1);
    assert.equal(left.relations.length,1);
    assert.deepEqual(snapshot(b),left);
    const members=async peer=>(await peer.call('zoneChildren',{zone:'review',parentId:containerId})).items.map(row=>row.id);
    assert.deepEqual(await members(a),['30']);
    assert.deepEqual(await members(b),['30']);
    for(const [local,remote] of [[a,b],[b,a]]){
      const result=await pull(local,remote);
      for(const key of ['received','applied','attachments','operations','pending','conflicts'])assert.equal(result[key],0,key);
      const counts=await local.call('syncPendingCounts');
      assert.equal(counts.pending+counts.staged,0);
    }
  });

  test('签名 HTTP 跨进程同步卡片和分片附件，保留离线冲突',{timeout:15000},async()=>{
    const root=os.tmpdir();
    mkdirSync(root,{recursive:true});
    const directory=mkdtempSync(join(root,'content-http-'));
    const localDir=join(directory,'local'),remoteDir=join(directory,'remote');
    const originalFile=join(directory,'样本.mp3');
    const originalBytes=Buffer.concat([Buffer.alloc(256*1024,42),Buffer.alloc(41,81)]);
    writeFileSync(originalFile,originalBytes);
    let asset;
    for(const path of [localDir,remoteDir]){
      const db=new Repository(path);
      try{
        db.importData([deck,card('20'),card('30')],'fixture');
        if(path===remoteDir)asset=importAsset(db,originalFile);
      }finally{db.close();}
    }
    const {worker,call}=await startWorker(localDir);
    const peer=fork(__filename,['--peer',remoteDir,asset.id],{execArgv:[]});
    const exited=once(peer,'exit');
    const started=once(peer,'message');
    try{
      await call('syncContentList',{after:null});
      await call('rename',{id:'30',title:'本机冲突版本'});
      const {port}=await Promise.race([started.then(([message])=>message),
        exited.then(([code])=>{throw Error('对端提前退出 '+code);})]);
      const address='127.0.0.1:'+port;
      const post=syncPeerPost(address,secret);
      const capabilities=await post('/sync/ping',{});
      assert.equal(capabilities.contentVersions,1);
      assert.equal(capabilities.contentAssets,1);
      assert.equal(capabilities.contentAnchorRanges,1);
      assert.equal(capabilities.contentSeq,1);
      assert.equal(capabilities.contentAck,1);
      assert.equal(capabilities.discardReceipts,1);
      assert.deepEqual(capabilities.build,{commit:'a'.repeat(40),digest:'b'.repeat(64),schema:30});
      const legacy=(path)=>fetch('http://'+address+path,{method:'POST',body:'{}',
        headers:{'x-sync-token':syncToken(secret,'POST',path,'{}')}});
      assert.equal((await (await legacy('/sync/ping')).json()).contentVersions,undefined);
      const denied=await legacy('/sync/content/ids');
      assert.equal(denied.status,401);
      await denied.arrayBuffer();
      { const r=await summary(post,call); assert.deepEqual(coreSummary(r),{received:2,applied:0,merged:0,attachments:0,conflicts:1,structureConflicts:0,pending:1}); }
      assert.equal((await call('get',{id:'20'})).title,'原卡');
      const corrupted=async(path,payload)=>{
        const reply=await post(path,payload);
        if(path==='/sync/content/asset'&&payload.offset>0){
          reply.chunk.data=Buffer.alloc(41,99).toString('base64');
        }
        return reply;
      };
      await assert.rejects(pullContentVersions(corrupted,call,true),/SHA-256 校验失败/);
      assert.equal(await call('asset',{id:asset.id}),undefined);
      assert.deepEqual(readdirSync(join(localDir,'assets')),[]);
      assert.deepEqual(coreSummary(await summary(post,call,true)),{received:0,applied:1,merged:0,attachments:1,conflicts:1,structureConflicts:0,pending:0});
      assert.equal((await call('get',{id:'20'})).title,'对端更新');
      assert.equal((await call('get',{id:'30'})).title,'本机冲突版本');
      const saved=await call('asset',{id:asset.id});
      assert.equal(saved.filename,asset.filename);
      assert.equal(saved.mime,'audio/mpeg');
      assert.deepEqual(readFileSync(join(localDir,'assets',saved.relativePath)),originalBytes);
      assert.deepEqual(coreSummary(await summary(post,call,true)),{received:0,applied:0,merged:0,attachments:0,conflicts:1,structureConflicts:0,pending:0});
      const [conflict]=await call('syncContentConflicts');
      assert.equal(conflict.nodeId,'30');
      assert.equal(conflict.versions.length,2);
      const selected=conflict.versions.find(version=>version.value.title==='对端冲突版本');
      const chosen=await call('syncChooseContent',{nodeId:'30',heads:conflict.versions.map(version=>version.id),selected:selected.id});
      assert.equal(chosen.status,'applied');
      assert.equal((await call('get',{id:'30'})).title,'对端冲突版本');
      assert.deepEqual(await call('syncContentConflicts'),[]);
      const missedReceipt=async(path,payload)=>{
        if(path==='/sync/content/ack')throw Error('lost acknowledgement');
        return post(path,payload);
      };
      await assert.rejects(pullContentVersions(missedReceipt,call,true,capabilities.deviceId,'local'),/lost acknowledgement/);
      const remoteDb=new Repository(remoteDir);
      try{
        assert.equal(remoteDb.getSetting('syncContentAck:local'),null);
        const again=await pullContentVersions(post,call,true,capabilities.deviceId,'local');
        assert.equal(again.received,0,'回执重试复用已经持久保存的接收进度');
        const receipt=remoteDb.getSetting('syncContentAck:local');
        assert.equal(receipt.indexId,remoteDb.getSetting('syncContentIndexId'));
        assert.equal(receipt.seq,Number(remoteDb.query('SELECT max(seq) seq FROM sync_content_versions').get().seq));
        const lower=await post('/sync/content/ack',{deviceId:'local',indexId:receipt.indexId,seq:0});
        assert.equal(lower.ok,true);
        assert.equal(remoteDb.getSetting('syncContentAck:local').seq,receipt.seq);
      }finally{remoteDb.close();}

    }finally{
      peer.kill();
      await exited;
      await worker.terminate();
    }
  });

  test('离线双端并发编辑时冲突不发回执，避免对端误判干净而静默自动合并',{timeout:15000},async(t)=>{
    const directory=mkdtempSync(join(os.tmpdir(),'dual-conflict-ack-'));
    const peers=[];
    t.after(async()=>{
      for(const {server,worker} of peers){
        const closed=new Promise(resolve=>server.close(resolve));
        server.closeAllConnections();
        await closed;
        await worker.terminate();
      }
      require('node:fs').rmSync(directory,{recursive:true,force:true});
    });
    const makePeer=async(name)=>{
      const dir=join(directory,name);
      const db=new Repository(dir);
      try{db.importData([deck,card('20')],'fixture');}finally{db.close();}
      const {worker,call}=await startWorker(dir);
      await call('syncContentList',{since:0});
      const server=createSyncHttpServer({
        contentSync:true,passphrase:()=>secret,verify:createSyncRequestVerifier(':memory:'),waitForDatabase:async()=>{},call,
        getVersion:()=>'test',deviceId:name,async promoteLegacyDecisions(){},async writeConflicts(){},onError(){},
      });
      server.listen(0,'127.0.0.1');
      await once(server,'listening');
      const peer={name,worker,call,server,post:syncPeerPost('127.0.0.1:'+server.address().port,secret)};
      peers.push(peer);
      return peer;
    };
    const peerA=await makePeer('peer-a');
    const peerB=await makePeer('peer-b');
    const nodeA=await peerA.call('get',{id:'20'});
    await peerA.call('save',{id:'20',revision:nodeA.revision,content:'甲机离线修改',answer:''});
    const nodeB=await peerB.call('get',{id:'20'});
    await peerB.call('save',{id:'20',revision:nodeB.revision,content:'乙机离线修改',answer:''});

    // 甲先拉乙 -> 甲有冲突，不应发回执让乙误判干净
    const rA=await pullContentVersions(peerB.post,peerA.call,true,'peer-b','peer-a');
    assert.equal(rA.conflicts,1);
    // 乙再拉甲 -> 乙也必须保留冲突，不能自动合并
    const rB=await pullContentVersions(peerA.post,peerB.call,true,'peer-a','peer-b');
    assert.equal(rB.conflicts,1);
    assert.equal(rB.merged,0);
    // 甲再拉乙 -> 冲突仍保留，不被覆盖
    const rA2=await pullContentVersions(peerB.post,peerA.call,true,'peer-b','peer-a');
    assert.equal(rA2.conflicts,1);

    // 甲裁决后双端收敛，回执正常送达
    const [conflict]=await peerA.call('syncContentConflicts');
    const selected=conflict.versions.find(v=>v.value.content==='甲机离线修改');
    await peerA.call('syncChooseContent',{nodeId:'20',heads:conflict.versions.map(v=>v.id),selected:selected.id});
    const rB2=await pullContentVersions(peerA.post,peerB.call,true,'peer-a','peer-b');
    assert.equal(rB2.conflicts,0);
    assert.equal((await peerB.call('get',{id:'20'})).content,'甲机离线修改');
  });
}
