const assert=require('node:assert/strict');
const {test}=require('node:test');
const {Worker}=require('node:worker_threads');
const {DatabaseClient}=require('../dist/storage-test.cjs');

test('a database worker that exits while a request is pending rejects the request', {timeout:5000}, async()=>{
 const worker=new Worker(`
   const {parentPort}=require('node:worker_threads');
   parentPort.on('message',()=>process.exit(9));
   parentPort.postMessage({ready:true});
 `,{eval:true});
 const failures=[];
 const client=new DatabaseClient(worker,error=>failures.push(error.message));
 try{
  await client.ready;
  await assert.rejects(client.request('info'),/资料库进程已退出（9）/);
  await assert.rejects(client.request('info'),/资料库进程已退出（9）/);
  assert.equal(client.available,false);
  assert.equal(failures.length,1);
 }finally{await client.close();}
});

test('a database worker that stops replying rejects pending requests and reports one failure', {timeout:5000}, async()=>{
 const worker=new Worker(`
   const {parentPort}=require('node:worker_threads');
   parentPort.on('message',()=>{});
   parentPort.postMessage({ready:true});
 `,{eval:true});
 const failures=[];
 const client=new DatabaseClient(worker,error=>failures.push(error.message),50);
 try{
  await client.ready;
  const first=assert.rejects(client.request('info'),/资料库请求超时/);
  const second=assert.rejects(client.request('get',{id:'card'}),/资料库请求超时/);
  await Promise.all([first,second]);
  assert.equal(client.available,false);
  assert.equal(failures.length,1);
 }finally{await client.close();}
});

test('a failed database startup is isolated from a later connection and a clean close', {timeout:5000}, async()=>{
 const broken=new Worker("const {parentPort}=require('node:worker_threads');parentPort.postMessage({fatal:'资料库打不开'});",{eval:true});
 const failures=[];
 const failed=new DatabaseClient(broken,error=>failures.push(error.message));
 await assert.rejects(failed.ready,/资料库打不开/);
 await failed.close();
 const replacement=new Worker(`
   const {parentPort}=require('node:worker_threads');
   parentPort.on('message',({id,payload})=>parentPort.postMessage({id,result:payload}));
   parentPort.postMessage({ready:true});
 `,{eval:true});
 const client=new DatabaseClient(replacement,error=>failures.push(error.message));
 try{
  assert.equal(await client.request('info','新连接'), '新连接');
  await assert.rejects(client.request('info',()=>{}),/could not be cloned/);
  assert.equal(await client.request('info','仍可读取'), '仍可读取');
 }finally{await client.close();}
 assert.deepEqual(failures,['资料库打不开']);
});


test('worker creation rolls back the node when study registration fails', {timeout:10000}, async()=>{
 const {mkdtempSync}=require('node:fs'),{tmpdir}=require('node:os'),{join,resolve}=require('node:path');
 const {Repository}=require('../dist/storage-test.cjs');
 const root=mkdtempSync(join(tmpdir(),'worker-create-'));
 const worker=new Worker(resolve('dist/worker.cjs'),{workerData:{libraryDir:join(root,'library'),trashDir:join(root,'trash')}});
 const client=new DatabaseClient(worker,()=>{});
 let db;
 try{
  await client.ready;
  db=new Repository(join(root,'library'));
  const parent=await client.request('create',{kind:'folder',title:'test'});
  const before=Number(db.query('SELECT count(*) n FROM nodes').get().n);
  db.db.exec("CREATE TRIGGER reject_registration BEFORE INSERT ON reading_state BEGIN SELECT RAISE(ABORT,'registration failed'); END");
  await assert.rejects(client.request('create',{kind:'topic',parentId:parent.node.id,title:'rollback'}),/registration failed/);
  assert.equal(Number(db.query('SELECT count(*) n FROM nodes').get().n),before);
  db.db.exec('DROP TRIGGER reject_registration');
  const created=await client.request('create',{kind:'topic',parentId:parent.node.id,title:'success'});
  assert.ok(db.query('SELECT 1 FROM reading_state WHERE node_id=?').get(created.node.id));
 }finally{if(db)db.close();await client.close();}
});

test('worker rejects malformed enrollment and undo payloads before mutating the library', {timeout:10000}, async()=>{
 const {mkdtempSync,rmSync}=require('node:fs'),{tmpdir}=require('node:os'),{join,resolve}=require('node:path');
 const root=mkdtempSync(join(tmpdir(),'worker-enrollment-'));
 const worker=new Worker(resolve('dist/worker.cjs'),{workerData:{libraryDir:join(root,'library'),trashDir:join(root,'trash'),locale:'en'}});
 const client=new DatabaseClient(worker,()=>{});
 try{
  await client.ready;
  const {node:folder}=await client.request('create',{kind:'folder',title:'Fixture'});
  const {node:card}=await client.request('create',{kind:'cloze',parentId:folder.id,title:'Card',content:'Question',answer:'Answer'});
  await client.request('save',{id:card.id,revision:card.revision,content:'Question',answer:'Answer'});
  const state=()=>client.request('nodeStudy',{id:card.id});
  const original=await state();
  const invalid=[
   ['setStudyEnabled',{id:card.id,enabled:'false'}],
   ['setStudyEnabled',{id:card.id,enabled:true,memoryMode:'reset'}],
   ['setStudyEnabledBatch',{ids:[card.id,1],enabled:true}],
   ['setPushEnabled',{id:card.id,enabled:0}],
   ['resetMemory',{id:1}],
   ['clearMemoryHistory',null],
  ];
  for(const args of invalid)await assert.rejects(client.request(...args));
  assert.deepEqual(await state(),original);
  const changes=await client.request('setStudyEnabledBatch',{ids:[card.id],enabled:true});
  assert.equal(changes.length,1);
  assert.equal((await state()).reviewEnabled,true);
  const bad={...changes[0],before:{...changes[0].before,reading:{...changes[0].before.reading,enabled:2}}};
  await assert.rejects(client.request('restoreStudyEnabledBatch',{changes:[changes[0],bad]}));
  assert.equal((await state()).reviewEnabled,true);
  await client.request('restoreStudyEnabledBatch',{changes});
  assert.equal((await state()).reviewEnabled,original.reviewEnabled);
  const start=()=>client.request('reviewStart',{folderId:folder.id,mode:'reading'});
  const proposed=snapshot=>({id:card.id,sessionId:snapshot.sessionId,token:snapshot.item.token,revision:snapshot.item.revision,memoryMode:'preserve'});
  const stale=proposed(await start()),active=proposed(await start());
  for(const input of [stale,{...active,id:'other'},{...active,memoryMode:'reset'},{...active,revision:active.revision+1}])
   await assert.rejects(client.request('enrollReadingCard',input));
  const {node:dependency}=await client.request('create',{kind:'cloze',parentId:folder.id,title:'Prerequisite',content:'Body',answer:'Answer'});
  await client.request('setPrerequisite',{id:card.id,prerequisiteId:dependency.id,mode:'require',expected:null});
  const {change,study}=await client.request('enrollReadingCard',active);
  assert.equal(study.item.id,dependency.id);
  assert.equal((await state()).reviewEnabled,true);
  const undo={change,sessionId:active.sessionId};
  await assert.rejects(client.request('undoReadingEnrollment',{...undo,change:{...change,before:change.after}}));
  assert.equal((await state()).reviewEnabled,true);
  assert.equal((await client.request('undoReadingEnrollment',undo)).item.id,card.id);
  const next=proposed(await client.request('reviewRefresh'));
  const second=await client.request('enrollReadingCard',{...next,memoryMode:'new'});
  // 取消待办先修后：撤销加入复习回到待办时，即使有未满足的记忆先修，card 仍可正常回到待办并立刻呈现
  assert.equal((await client.request('undoReadingEnrollment',{change:second.change,sessionId:next.sessionId})).item.id,card.id);
  assert.equal((await state()).pushEnabled,true);
  await client.request('setPrerequisite',{id:card.id,prerequisiteId:dependency.id,mode:null,expected:'require'});
  const reopened=proposed(await client.request('reviewFocus',{id:card.id}));
  const third=await client.request('enrollReadingCard',reopened);
  await client.request('reviewStop');
  assert.equal(await client.request('undoReadingEnrollment',{change:third.change,sessionId:reopened.sessionId}),null);
  assert.deepEqual(await state(),original);
 }finally{await client.close();rmSync(root,{recursive:true,force:true});}
});

test('worker validates session commands and undo snapshots before changing a live session', {timeout:10000}, async()=>{
 const {mkdtempSync,rmSync}=require('node:fs'),{tmpdir}=require('node:os'),{join,resolve}=require('node:path');
 const root=mkdtempSync(join(tmpdir(),'worker-review-'));
 const worker=new Worker(resolve('dist/worker.cjs'),{workerData:{libraryDir:join(root,'library'),trashDir:join(root,'trash')}});
 const client=new DatabaseClient(worker,()=>{});
 try{
  await client.ready;
  const {node:folder}=await client.request('create',{kind:'folder',title:'Fixture'});
  const {node:card}=await client.request('create',{kind:'cloze',parentId:folder.id,title:'Card',content:'Question',answer:'Answer'});
  await client.request('setStudyEnabled',{id:card.id,enabled:true});
  const deck=await client.request('zoneCreateContainer',{zone:'review',title:'Fixture deck'});
  await client.request('zoneMoveCards',{zone:'review',cardIds:[card.id],containerId:deck});
  const active=await client.request('reviewStart',{folderId:deck,mode:'cards'});
  assert.equal(active.item.id,card.id);
  const submission={sessionId:active.sessionId,token:active.item.token,revision:active.item.revision};
  const invalid=[
   ['reviewStart',{folderId:folder.id,mode:'unknown'}],
   ['reviewGrade',{...submission,rating:'4'}],
   ['reviewGrade',{...submission,rating:4,action:'read'}],
   ['reviewGrade',{...submission,rating:1,againChildren:[{id:card.id,revision:-1}]}],
   ['reviewGrade',{...submission,rating:4,position:Infinity}],
   ['pauseCard',{...submission,revision:String(submission.revision)}],
   ['buryCard',{...submission,token:null}],
  ];
  for(const args of invalid)await assert.rejects(client.request(...args));
  assert.equal(await client.request('reviewRefresh',{sessionId:'different'}),null);
  const refresh=()=>client.request('reviewRefresh',{sessionId:active.sessionId});
  assert.equal((await refresh()).item.token,submission.token);

  const pause=await client.request('pauseCard',submission);
  assert.equal((await client.request('nodeStudy',{id:card.id})).reviewEnabled,false);
  const bad={...pause.change,before:{...pause.change.before,review:{...pause.change.before.review,stage:6}}};
  await assert.rejects(client.request('undoPauseCard',{change:bad,sessionId:active.sessionId}));
  assert.equal((await client.request('nodeStudy',{id:card.id})).reviewEnabled,false);

  const restored=await client.request('undoPauseCard',{change:pause.change,sessionId:active.sessionId});
  const {token,revision}=restored.item;
  const graded=await client.request('reviewGrade',{sessionId:active.sessionId,token,revision,rating:4});
  assert.equal(graded.completed,1);
  await assert.rejects(client.request('reviewUndo',{eventId:''}));
  assert.equal((await refresh()).completed,1);
  const undone=await client.request('reviewUndo',{eventId:token});
  assert.equal(undone.completed,0);
  assert.equal(undone.item.id,card.id);
 }finally{await client.close();rmSync(root,{recursive:true,force:true});}
});

test('worker rejects malformed prerequisite and scheduling settings without changing saved values', {timeout:10000}, async()=>{
 const {mkdtempSync,rmSync}=require('node:fs'),{tmpdir}=require('node:os'),{join,resolve}=require('node:path');
 const root=mkdtempSync(join(tmpdir(),'worker-study-settings-'));
 const worker=new Worker(resolve('dist/worker.cjs'),{workerData:{libraryDir:join(root,'library'),trashDir:join(root,'trash')}});
 const client=new DatabaseClient(worker,()=>{});
 try{
  await client.ready;
  const {node:folder}=await client.request('create',{kind:'folder',title:'Fixture'});
  const {node:a}=await client.request('create',{kind:'cloze',parentId:folder.id,title:'A',content:'Text',answer:'Answer'});
  const {node:b}=await client.request('create',{kind:'cloze',parentId:folder.id,title:'B',content:'Text',answer:'Answer'});
  const config=await client.request('configGet');
  const saved=await client.request('configSave',{settings:{...config.settings,prerequisiteReviewDays:8},shortcuts:config.shortcuts});
  assert.equal(saved.settings.prerequisiteReviewDays,8);
  const deck=await client.request('deckConfigSave',{folderId:folder.id,overrides:{prerequisiteReadingDays:9}});
  assert.equal(deck.effective.prerequisiteReviewDays,8);
  assert.equal(deck.effective.prerequisiteReadingDays,9);
  const edge={id:a.id,prerequisiteId:b.id};
  const invalid=[
   ['configSave',{}],
   ['configSave',{settings:[],shortcuts:saved.shortcuts}],
   ['configSave',{settings:saved.settings,shortcuts:null}],
   ['deckConfigSave',{folderId:folder.id,overrides:[]}],
   ['setPrerequisite',{...edge,mode:'require'}],
   ['setPrerequisite',{...edge,mode:'require',expected:false}],
   ['setPriority',{id:a.id,priority:'4'}],
   ['setPriority',{id:a.id,priority:4,reading:{position:Infinity}}],
   ['setCardHold',{id:a.id,hold:'false'}],
  ];
  for(const args of invalid)await assert.rejects(client.request(...args));
  assert.equal((await client.request('configGet')).settings.prerequisiteReviewDays,8);
  assert.equal((await client.request('deckConfig',{folderId:folder.id})).effective.prerequisiteReadingDays,9);
  assert.equal((await client.request('nodeStudy',{id:a.id})).hold,false);
  assert.equal((await client.request('nodeStudy',{id:a.id})).priority,null);
  const added=await client.request('setPrerequisite',{...edge,mode:'require',expected:null});
  assert.deepEqual(added.cards.map(card=>card.mode),['require']);
  await assert.rejects(client.request('setPrerequisite',{...edge,mode:null,expected:'ignore'}));
  const removed=await client.request('setPrerequisite',{...edge,mode:null,expected:'require'});
  assert.deepEqual(removed.cards,[]);
  await client.request('setPriority',{id:a.id,priority:4});
  await client.request('setCardHold',{id:a.id,hold:true});
  const state=await client.request('nodeStudy',{id:a.id});
  assert.equal(state.hold,true);
  assert.equal(state.priority,4);
  const inherited=await client.request('deckConfigSave',{folderId:folder.id,overrides:null});
  assert.equal(inherited.overrides,null);
  assert.equal(inherited.effective.prerequisiteReadingDays,saved.settings.prerequisiteReadingDays);
 }finally{await client.close();rmSync(root,{recursive:true,force:true});}
});

test('overlapping profile updates preserve inherited and overridden scheduling settings in the worker', {timeout:10000}, async()=>{
 const {mkdtempSync,rmSync}=require('node:fs'),{tmpdir}=require('node:os'),{join,resolve}=require('node:path');
 const {settingsHash,settingVersionId}=require('../dist/storage-test.cjs');
 const root=mkdtempSync(join(tmpdir(),'worker-profile-race-'));
 const worker=new Worker(resolve('dist/worker.cjs'),{workerData:{libraryDir:join(root,'library'),trashDir:join(root,'trash')}});
 const client=new DatabaseClient(worker,()=>{});
 try{
  await client.ready;
  const {node:folder}=await client.request('create',{kind:'folder',title:'Fixture'});
  const original=await client.request('configGet');
  const saveGlobal=days=>client.request('configSave',{settings:{...original.settings,prerequisiteReviewDays:days},shortcuts:original.shortcuts});
  const saveDeck=days=>client.request('deckConfigSave',{folderId:folder.id,overrides:{prerequisiteReadingDays:days}});
  const deck=()=>client.request('deckConfig',{folderId:folder.id});
  await Promise.all([saveGlobal(12),saveDeck(13)]);
  assert.equal((await deck()).effective.prerequisiteReviewDays,12);
  assert.equal((await deck()).effective.prerequisiteReadingDays,13);
  await Promise.all([saveDeck(15),saveGlobal(14)]);
  assert.equal((await deck()).effective.prerequisiteReviewDays,14);
  assert.equal((await deck()).effective.prerequisiteReadingDays,15);

  const key='prerequisiteReviewDays';
  const snapshots=await client.request('syncSettingsExport',{deviceId:'fixture-local'});
  const baseline=snapshots.find(item=>item.key===key);
  const remote={key,value:16,updatedAt:baseline.updatedAt+1,deviceId:'fixture-peer',valueHash:settingsHash(16),
    ancestors:[settingVersionId(baseline)]};
  const [,received]=await Promise.all([saveDeck(17),client.request('syncSettingsReceive',{
   snapshots:[remote],peer:'fixture-peer',deviceId:'fixture-local',
  })]);
  assert.deepEqual(received.applied,[key]);
  assert.equal((await deck()).effective.prerequisiteReviewDays,16);
  assert.equal((await deck()).effective.prerequisiteReadingDays,17);

  const [,folderResult]=await Promise.all([saveDeck(18),client.request('create',{kind:'folder',title:'Other'})]);
  assert.equal((await deck()).effective.prerequisiteReadingDays,18);
  assert.equal((await client.request('deckConfig',{folderId:folderResult.node.id})).effective.prerequisiteReviewDays,16);

  const [rejected,valid]=await Promise.allSettled([client.request('deckConfigSave',{
   folderId:folder.id,overrides:{fsrsVersion:'unknown'},
  }),saveDeck(19)]);
  assert.equal(rejected.status,'rejected');
  assert.equal(valid.status,'fulfilled');
  assert.equal((await deck()).effective.prerequisiteReadingDays,19);
 }finally{await client.close();rmSync(root,{recursive:true,force:true});}
});

test('the worker trains from eligible review snapshots with the saved cutoff and local timezone', {timeout:20000}, async()=>{
 const {mkdtempSync,rmSync}=require('node:fs'),{tmpdir}=require('node:os'),{join,resolve}=require('node:path');
 const {Repository}=require('../dist/storage-test.cjs');
 const {convertCsvToFsrsItemsWithCardIds}=require('@open-spaced-repetition/binding');
 const root=mkdtempSync(join(tmpdir(),'worker-training-')),libraryDir=join(root,'library');
 const db=new Repository(libraryDir);
 let client;
 try{
  const directory=db.create({kind:'folder',title:'目录'}).node;
  const makeDeck=(title,parentId=null)=>({title,id:db.zones.createContainer('review',title,parentId)});
  const parent=makeDeck('Parent'),child=makeDeck('Child',parent.id),previewOnly=makeDeck('Only previews');
  const {StudyService}=require('../dist/storage-test.cjs');
  const study=await StudyService.create(db);
  const makeCard=deck=>{
   const card=db.create({kind:'cloze',parentId:directory.id,content:'Question',answer:'Answer'}).node;
   study.register(card.id);
   db.zones.moveCards('review',[card.id],deck.id);
   return card;
  };
  const a=makeCard(parent),b=makeCard(child),previewCard=makeCard(previewOnly);
  const insert=db.query('INSERT INTO review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details,undone_at) VALUES(?,?,?,?,?,?,?,?,?)');
  const timezone=Intl.DateTimeFormat().resolvedOptions().timeZone;
  const modelVersion='FSRS-6';
  let serial=0;
  const write=(card,at,state,details={},undoneAt=null)=>{
   serial++;
   insert.run('fixture:'+String(serial).padStart(4,'0'),card.id,at,3,'fixture',JSON.stringify({state}),'null',JSON.stringify(details),undoneAt);
   return [card.id,at,3,state,0].join(',');
  };
  const eligible=[[],[]];
  for(let day=0;day<26;day++){
   for(const [index,card] of [a,b].entries()){
    eligible[index].push(write(card,new Date(2025,0,10+day,4,30).getTime(),day?2:0));
    eligible[index].push(write(card,new Date(2025,0,10+day,5,30).getTime(),2));
   }
  }
  const excludedAt=new Date(2025,2,1,6).getTime();
  for(let i=0;i<50;i++)write(previewCard,excludedAt+i,2,{anki:{type:3,factor:0}});
  write(a,excludedAt,2,{anki:{type:4}});
  write(a,excludedAt,2,{anki:{type:5}});
  write(a,excludedAt,2,{},excludedAt+1);
  write(a,0,2);
  write(a,excludedAt,2);
  db.query("UPDATE review_log SET rating=2.5 WHERE event_id=?").run("fixture:"+String(serial).padStart(4,"0"));
  const samples=(csv,cutoff)=>{
   const text=['card_id,review_time,review_rating,review_state,review_duration',...csv].join('\n');
   return convertCsvToFsrsItemsWithCardIds(new TextEncoder().encode(text),cutoff,timezone,modelVersion).items.length;
  };
  client=new DatabaseClient(new Worker(resolve('dist/worker.cjs'),{workerData:{libraryDir,locale:'en'}}),()=>{});
  await client.ready;
  const list=await client.request('optimizeDeckList');
  assert.deepEqual(list.filter(item=>[parent.id,child.id,previewOnly.id].includes(item.folderId)),
    [{folderId:parent.id,title:parent.title,count:104},{folderId:child.id,title:child.title,count:52}]);
  const config=await client.request('configGet');
  const saveCutoff=dayStartHour=>client.request('configSave',{settings:{...config.settings,dayStartHour,fsrsVersion:modelVersion,
    fsrsWeights:[],rescheduleOnChange:false},shortcuts:config.shortcuts});
  const input={folderId:parent.id,modelVersion,enableShortTerm:true,currentWeights:null};
  const preview=()=>client.request('optimizeDeck',{...input,nextDayStartsAt:0,timezone:0});
  await saveCutoff(4);
  const byFour=await preview();
  assert.equal(byFour.reviewCount,104);
  assert.equal(byFour.trainingItemCount,samples(eligible.flat(),4));
  await saveCutoff(5);
  const byFive=await preview();
  assert.equal(byFive.trainingItemCount,samples(eligible.flat(),5));
  assert.notEqual(byFour.trainingItemCount,byFive.trainingItemCount);
  const direct=await client.request('optimizeDeckApply',{folderId:parent.id});
  assert.equal(direct.reviewCount,104);
  assert.equal(direct.trainingItemCount,samples(eligible.flat(),5));
  assert.equal(direct.applied,false);
  assert.equal(direct.assessment?.reason,'no-improvement');
  assert.deepEqual((await client.request('deckConfig',{folderId:parent.id})).effective.fsrsWeights,[]);
  const limitedInput={...input,includeDescendants:false,maxRows:52};
  const limited=await client.request('optimizeDeck',limitedInput);
  assert.equal(limited.reviewCount,52);
  assert.equal(limited.trainingItemCount,samples(eligible[0],5));
  assert.equal(samples(eligible[0].slice(-50),5),0);
  await assert.rejects(client.request('optimizeDeck',{...limitedInput,maxRows:50}),/No training reviews/);
  const inFlight=preview();
  await client.request('configGet');
  const added=write(a,excludedAt+3,2);
  assert.equal((await inFlight).reviewCount,104);
  const next=await preview();
  assert.equal(next.reviewCount,105);
  assert.equal(next.trainingItemCount,samples([...eligible.flat(),added],5));
 }finally{
  if(client)await client.close();
  db.close();
  rmSync(root,{recursive:true,force:true});
 }
});

test('worker rejects malformed trash writes and preserves normal delete, restore and cleanup', {timeout:10000}, async()=>{
 const {mkdtempSync,rmSync}=require('node:fs'),{tmpdir}=require('node:os'),{join,resolve}=require('node:path');
 const {Repository}=require('../dist/storage-test.cjs');
 const root=mkdtempSync(join(tmpdir(),'worker-trash-')),libraryDir=join(root,'library');
 const client=new DatabaseClient(new Worker(resolve('dist/worker.cjs'),{workerData:{libraryDir,trashDir:join(root,'trash'),locale:'en'}}),()=>{});
 try{
  await client.ready;
  const req=(action,payload)=>client.request(action,payload);
  const create=async(kind,title,parentId=null)=>(await req('create',{kind,title,parentId})).node;
  const top=await create('folder','Top'),folder=await create('folder','Subtree',top.id);
  const child=await create('topic','Child',folder.id);
  const childParent=async()=>(await req('get',{id:child.id}))?.parentId??null;
  for(const payload of [{id:folder.id,mode:'singel'},{id:folder.id,mod:'single'},{id:folder.id,mode:false},{id:9}]){
   await assert.rejects(req('remove',payload),/Invalid request/);
   assert.equal(await childParent(),folder.id);
  }
  for(const action of ['undoCreation','trashRestore','trashPurge']){
   for(const payload of [{id:1},{id:''},null])await assert.rejects(req(action,payload),/Invalid request/);
  }
  assert.equal((await req('remove',{id:folder.id,mode:'single'})).children,1);
  assert.equal(await childParent(),top.id);
  assert.deepEqual(await req('trashRestore',{id:folder.id}),{parentId:top.id,title:'Subtree'});
  assert.equal(await childParent(),folder.id);
  await req('remove',{id:folder.id});
  assert.equal(await req('get',{id:child.id}),null);
  const future=Date.now()+40*86400000;
  for(const payload of [{now:future,retentionDays:7},{retentionDays:'7'},{retentionDays:3},{retentionDays:7.5},{retentionDays:3651},null])
   await assert.rejects(req('trashCleanup',payload),/Invalid request/);
  const ids=async()=>(await req('trashList',{})).map(row=>row.nodeId);
  assert.ok((await ids()).includes(folder.id));
  assert.ok((await ids()).includes(child.id));
  assert.deepEqual(await req('trashCleanup'),{purged:0});
  assert.deepEqual(await req('trashCleanup',{}),{purged:0});
  await req('trashRestore',{id:folder.id});
  assert.equal(await childParent(),folder.id);
  const expired=await create('topic','Expired',top.id);
  await req('remove',{id:expired.id,mode:'branch'});
  const db=new Repository(libraryDir);
  try{db.query('UPDATE trash SET deleted_at=? WHERE node_id=?').run(Date.now()-8*86400000,expired.id);}
  finally{db.close();}
  assert.deepEqual(await req('trashCleanup',{retentionDays:7}),{purged:1});
  assert.ok(!(await ids()).includes(expired.id));
  const purged=await create('topic','Purge',top.id);
  await req('remove',{id:purged.id});
  assert.equal(await req('trashPurge',{id:purged.id}),true);
  assert.ok(!(await ids()).includes(purged.id));
  const undone=await create('topic','Undo',top.id);
  await req('move',{id:undone.id,parentId:folder.id});
  assert.deepEqual(await req('undoCreation',{id:undone.id}),{parentId:top.id,removedFromId:folder.id,anchor:null});
  assert.equal(await req('get',{id:undone.id}),null);
 }finally{await client.close();rmSync(root,{recursive:true,force:true});}
});

test('worker validates directory snapshots and rolls back failed moves and parent undo', {timeout:10000}, async()=>{
 const {mkdtempSync,rmSync}=require('node:fs'),{tmpdir}=require('node:os'),{join,resolve}=require('node:path');
 const {Repository}=require('../dist/storage-test.cjs');
 const root=mkdtempSync(join(tmpdir(),'worker-moves-')),libraryDir=join(root,'library');
 const client=new DatabaseClient(new Worker(resolve('dist/worker.cjs'),{workerData:{libraryDir,locale:'en'}}),()=>{});
 try{
  await client.ready;
  const req=(action,payload)=>client.request(action,payload);
  const make=async(kind,title,parentId=null)=>(await req('create',{kind,title,parentId})).node;
  const left=await make('folder','Left'),owner=await make('folder','Owner');
  const right=await make('folder','Right',owner.id),folder=await make('folder','Child folder',right.id);
  const a=await make('topic','A',left.id),b=await make('topic','B',left.id),peer=await make('topic','Peer',right.id);
  const snapshot=async()=>Promise.all([a,b,peer,folder,owner].map(async({id})=>{
   const {parentId,folderId,position}=await req('get',{id});
   return {id,parentId,folderId,position};
  }));
  const original=await snapshot(),aPosition=original[0].position;
  const malformed=[
   ['move',{id:a.id}],['move',{id:1,parentId:left.id}],
   ['restoreMove',{id:a.id,parentId:left.id}],
   ['moveCards',{ids:a.id,parentId:right.id}],
   ['moveCards',{ids:[a.id],parentId:right.id,afterPeer:'false'}],
   ['moveCards',{ids:[a.id],parentId:right.id,includeFolders:1}],
   ['restoreMovedCards',{previous:[],expectedParentId:left.id,order:[{id:a.id,before:'bad-position',after:aPosition}]}],
   ['restoreMovedCards',{previous:[{id:a.id,parentId:left.id},{id:a.id,parentId:right.id}],expectedParentId:left.id}],
   ['restoreMovedCards',{previous:[],expectedParentId:left.id,order:[{id:a.id,before:Infinity,after:aPosition}]}],
  ];
  for(const [action,payload] of malformed)await assert.rejects(req(action,payload),/Invalid request/);
  assert.deepEqual(await snapshot(),original);
  const dragged={id:a.id,parentId:left.id};
  await assert.rejects(req('moveAsParent',{dragged,target:{id:folder.id,parentId:right.id}}),/destination must be a folder/i);
  await assert.rejects(req('moveCards',{ids:[a.id,owner.id],parentId:right.id,includeFolders:true}));
  assert.deepEqual(await snapshot(),original);
  const batch=await req('moveCards',{ids:[a.id,b.id],parentId:right.id,peerId:peer.id,afterPeer:true});
  assert.deepEqual(batch.affectedParents,[right.id,left.id]);
  assert.equal((await req('get',{id:a.id})).folderId,right.id);
  await req('move',{id:b.id,parentId:left.id});
  const movedOne=await snapshot();
  await assert.rejects(req('restoreMovedCards',{previous:batch.moved,expectedParentId:right.id,order:batch.order}));
  assert.deepEqual(await snapshot(),movedOne);
  await req('move',{id:b.id,parentId:right.id});
  await req('restoreMovedCards',{previous:batch.moved,expectedParentId:right.id,order:batch.order});
  assert.deepEqual(await snapshot(),original);
  const wrap=await req('moveAsParent',{dragged,target:{id:peer.id,parentId:right.id}});
  assert.deepEqual(wrap.affectedParents,[left.id,right.id,a.id]);
  assert.equal((await req('get',{id:peer.id})).parentId,a.id);
  const db=new Repository(libraryDir);
  try{
   const update=db.query('UPDATE nodes SET position=? WHERE id=?');
   update.run(wrap.undo.target.position+10,peer.id);
   const edited=await snapshot();
   await assert.rejects(req('restoreParentMove',wrap.undo));
   assert.deepEqual(await snapshot(),edited);
   update.run(wrap.undo.target.position,peer.id);
  }finally{db.close();}
  await req('restoreParentMove',wrap.undo);
  assert.deepEqual(await snapshot(),original);
 }finally{await client.close();rmSync(root,{recursive:true,force:true});}
});

test('worker restores directed highlights and rolls back invalid relation batches', {timeout:10000}, async()=>{
 const {mkdtempSync,rmSync}=require('node:fs'),{tmpdir}=require('node:os'),{join,resolve}=require('node:path');
 const {Repository}=require('../dist/storage-test.cjs');
 const root=mkdtempSync(join(tmpdir(),'worker-relations-')),libraryDir=join(root,'library');
 const client=new DatabaseClient(new Worker(resolve('dist/worker.cjs'),{workerData:{libraryDir,locale:'en'}}),()=>{});
 try{
  await client.ready;
  const req=(action,payload)=>client.request(action,payload);
  const make=async(kind,title,parentId=null)=>(await req('create',{kind,title,parentId,content:kind==='folder'?'':'Example',answer:kind==='cloze'?'Answer':''})).node;
  const folder=await make('folder','Deck');
  const [a,b,c,d,target]=await Promise.all(['A','B','C','D','Target'].map(title=>make('cloze',title,folder.id)));
  const edge=(parent,child)=>({parentId:parent.id,childId:child.id});
  for(const child of [b,c,d])await req('addMemoryChild',{id:a.id,targetId:child.id});
  const edges=()=>req('memoryEdges',{ids:[a,b,c,d,target].map(node=>node.id)});
  const db=new Repository(libraryDir);
  try{
   const events=()=>db.query('SELECT count(*) n FROM memory_events').get().n;
   const before=await edges(),eventCount=events();
   const malformed=[
    ['restoreMemoryEdges',{after:[edge(a,b)]}],
    ['restoreMemoryEdges',{before:[edge(a,a)],after:[]}],
    ['restoreMemoryEdges',{changes:[{before:[],after:[]},{before:null,after:[]}]}],
    ['restoreCardRelations',{removed:[{...edge(a,b),kind:'other'}],promoted:[]}],
    ['restoreCardRelations',{removed:[{...edge(a,b),kind:'related',sourceId:c.id,anchor:null}],promoted:[]}],
    ['restoreCardRelations',{removed:[{...edge(a,b),kind:'related',sourceId:a.id,anchor:{}}],promoted:[]}],
    ['removeCardRelation',{id:a.id,relation:{...edge(a,b),kind:0}}],
    ['relateMemoryCards',{ids:c.id,targetId:target.id,zone:'child'}],
   ];
   for(const [action,payload] of malformed)await assert.rejects(req(action,payload),/Invalid request/);
   await assert.rejects(req('restoreMemoryEdges',{before:[edge(b,a)],after:[]}));
   await assert.rejects(req('restoreMemoryEdges',{before:[edge(folder,a)],after:[]}));
   await assert.rejects(req('restoreMemoryEdges',{changes:[{before:[edge(b,a)],after:[]},{before:[edge(target,a)],after:[]}]}));
   await assert.rejects(req('relateMemoryCards',{ids:[c.id,folder.id],targetId:target.id,zone:'child'}));
   assert.deepEqual(await edges(),before);
   assert.equal(events(),eventCount);
   const moved=await req('relateMemoryCards',{ids:[c.id,d.id],targetId:target.id,zone:'child'});
   assert.equal(moved.length,2);
   assert.ok((await edges()).some(e=>e.parentId===target.id&&e.childId===d.id));
   await req('restoreMemoryEdges',{changes:moved});
   assert.deepEqual(await edges(),before);
   const directed=(from,to)=>req('setDirectedHighlight',{sourceId:a.id,targetId:b.id,from,to,section:'question',revision:a.revision});
   await directed(0,7);
   const initial=await req('anchors',{id:a.id});
   const undo=await req('removeCurrentCardRelations',{id:a.id});
   assert.equal(undo.removed.find(item=>item.kind==='related').sourceId,a.id);
   assert.deepEqual(await req('anchors',{id:a.id}),[]);
   assert.equal(await req('restoreCardRelations',undo),true);
   assert.deepEqual(await req('anchors',{id:a.id}),initial);
   const last=db.query("SELECT payload FROM memory_events WHERE scope='relation' AND state='on' AND json_extract(payload,'$.kind')='related' ORDER BY updated_at DESC LIMIT 1").get();
   assert.equal(JSON.parse(last.payload).anchor.quote,'Example');
   await req('setPrerequisite',{id:b.id,prerequisiteId:a.id,mode:'require',expected:null});
   await req('setPrerequisite',{id:c.id,prerequisiteId:b.id,mode:'require',expected:null});
   const priorEdges=await edges();
   const batch=await req('removeCurrentCardRelations',{ids:[a.id,b.id,b.id]});
   assert.equal(batch.prerequisites.length,2);
   assert.deepEqual((await req('memoryTree',{id:b.id})).prerequisites,[]);
   assert.equal(await req('restoreCardRelations',batch),true);
   assert.deepEqual(await edges(),priorEdges);
   assert.deepEqual((await req('memoryTree',{id:b.id})).prerequisites,[a.id]);
   const again=await req('removeCurrentCardRelations',{id:a.id});
   await directed(0,2);
   await req('restoreCardRelations',again);
   assert.equal((await req('anchors',{id:a.id}))[0].anchor.quote,'Ex');
  }finally{db.close();}
 }finally{await client.close();rmSync(root,{recursive:true,force:true});}
});

test('worker scopes image occlusion undo to its image and publishes the committed cards', {timeout:10000}, async()=>{
 const {mkdtempSync,rmSync}=require('node:fs'),{tmpdir}=require('node:os'),{join,resolve}=require('node:path');
 const {randomUUID}=require('node:crypto'),{Repository}=require('../dist/storage-test.cjs');
 const root=mkdtempSync(join(tmpdir(),'worker-occlusion-')),libraryDir=join(root,'library');
 const assetId='a'.repeat(64),token='![[asset:'+assetId+'|420]]',content='Keep this text. '+token;
 const db=new Repository(libraryDir);
 try{db.registerAsset({id:assetId,filename:'figure.png',mime:'image/png',size:1,relativePath:assetId+'.png'});}
 finally{db.close();}
 const worker=new Worker(resolve('dist/worker.cjs'),{workerData:{libraryDir,trashDir:join(root,'trash'),locale:'en'}});
 const client=new DatabaseClient(worker,()=>{});
 try{
  await client.ready;
  const get=id=>client.request('get',{id});
  const {node:folder}=await client.request('create',{kind:'folder',title:'Images'});
  const {node:source}=await client.request('create',{kind:'topic',parentId:folder.id,title:'Figure',content});
  const {node:unrelated}=await client.request('create',{kind:'cloze',parentId:folder.id,title:'Unrelated',content:token});
  const box={id:randomUUID(),x:0.1,y:0.2,width:0.3,height:0.2};
  const input={id:source.id,section:'question',from:content.indexOf(token),token,revision:source.revision,boxes:[box]};
  await assert.rejects(client.request('saveImageOcclusion',{...input,section:'typo'}));
  assert.equal((await get(source.id)).content,content);
  const {undo,saved,parents}=await client.request('saveImageOcclusion',input);
  assert.deepEqual(parents,[source.id]);
  assert.equal(undo.sourceId,source.id);
  assert.equal(undo.assetId,assetId);
  const [child]=undo.created,[change]=undo.changes;
  assert.equal(saved[0].content,change.after);
  assert.ok(saved[0].documents);
  assert.equal(saved[0].revision,(await get(source.id)).revision);
  assert.equal((await get(child)).parentId,source.id);
  const updated=await client.request('saveImageOcclusion',{
   ...input,revision:saved[0].revision,token:change.after.slice(input.from),boxes:[{...box,x:0.2}],
  });
  assert.deepEqual(updated.parents,[]);
  assert.deepEqual(updated.saved.map(card=>card.id),[source.id,child]);
  await assert.rejects(client.request('undoImageOcclusion',undo));
  await client.request('undoImageOcclusion',updated.undo);
  for(const invalid of [
   {...undo,changes:[{...change,section:'typo'}]},
   {...undo,changes:[{...change,before:'Changed ordinary text. '+token}]},
   {...undo,changes:[change,change]},
   {...undo,created:[child,child]},
   {...undo,created:[child,unrelated.id]},
  ])await assert.rejects(client.request('undoImageOcclusion',invalid));
  assert.equal((await get(source.id)).content,change.after);
  assert.equal((await get(unrelated.id)).content,token);
  assert.ok(await get(child));
  const reverted=await client.request('undoImageOcclusion',undo);
  assert.deepEqual(reverted.parents,[source.id]);
  assert.equal(reverted.saved[0].content,content);
  assert.equal(reverted.saved[0].revision,(await get(source.id)).revision);
  assert.equal(await get(child),null);
 }finally{await client.close();rmSync(root,{recursive:true,force:true});}
});

test('worker validates highlight paste requests and restores only its unchanged undo snapshot', {timeout:10000}, async()=>{
 const {mkdtempSync,rmSync}=require('node:fs'),{tmpdir}=require('node:os'),{join,resolve}=require('node:path');
 const root=mkdtempSync(join(tmpdir(),'worker-highlight-'));
 const client=new DatabaseClient(new Worker(resolve('dist/worker.cjs'),{
  workerData:{libraryDir:join(root,'library'),trashDir:join(root,'trash'),locale:'en'},
 }),()=>{});
 try{
  await client.ready;
  const request=(action,payload)=>client.request(action,payload);
  const create=async data=>(await request('create',data)).node;
  const folder=await create({kind:'folder',title:'Fixture'});
  const source=await create({kind:'topic',parentId:folder.id,title:'Source',content:'Quote'});
  const target=await create({kind:'topic',parentId:folder.id,title:'Target',content:'Old',answer:'Answer'});
  const child=await create({kind:'material',parentId:source.id,from:0,to:5,revision:source.revision});
  const input={childId:child.id,sourceId:source.id,sourceSection:'question',targetId:target.id,
   targetRevision:target.revision,section:'question',from:0,to:3,document:{text:'Quote',objects:[]},expectedDocument:target.documents.content};
  for(const invalid of [{...input,section:'typo'},{...input,sourceSection:null},{...input,from:'0'},{...input,to:-1}])
   await assert.rejects(request('pasteHighlight',invalid));
  const get=id=>request('get',{id});
  assert.equal((await get(child.id)).parentId,source.id);
  assert.equal((await get(target.id)).content,'Old');
  const {response,saved,parents}=await request('pasteHighlight',input);
  assert.deepEqual(parents,[source.id,target.id]);
  assert.equal(saved.content,'Quote');
  assert.equal(saved.answer,'Answer');
  const snapshot=response.undo;
  for(const invalid of [
   {...snapshot,proof:undefined},{...snapshot,section:'answer'},
   {...snapshot,before:{text:'Unrelated',objects:[]}},{...snapshot,previousParentId:folder.id},
  ])await assert.rejects(request('undoHighlightPaste',invalid));
  assert.equal((await get(child.id)).parentId,target.id);
  assert.equal((await get(target.id)).content,'Quote');
  const restored=await request('undoHighlightPaste',snapshot);
  assert.equal(restored.saved.content,'Old');
  assert.equal(restored.saved.answer,'Answer');
  assert.equal((await get(child.id)).parentId,source.id);
  await assert.rejects(request('undoHighlightPaste',snapshot));
 }finally{await client.close();rmSync(root,{recursive:true,force:true});}
});

test('worker validates attachment bin mutations and returns committed summaries', {timeout:10000}, async()=>{
 const {mkdtempSync,mkdirSync,writeFileSync,rmSync}=require('node:fs'),{tmpdir}=require('node:os'),{join,resolve}=require('node:path');
 const {Repository}=require('../dist/storage-test.cjs');
 const root=mkdtempSync(join(tmpdir(),'worker-asset-bin-')),libraryDir=join(root,'library'),trashDir=join(root,'trash');
 const db=new Repository(libraryDir,trashDir),asset={id:'fixture',filename:'file.txt',mime:'text/plain',size:3,relativePath:'file.txt'};
 try{mkdirSync(join(libraryDir,'assets'),{recursive:true});writeFileSync(join(libraryDir,'assets','file.txt'),'abc');db.registerAsset(asset);}
 finally{db.close();}
 const client=new DatabaseClient(new Worker(resolve('dist/worker.cjs'),{workerData:{libraryDir,trashDir,locale:'en'}}),()=>{});
 try{
  await client.ready;
  const request=(action,payload)=>client.request(action,payload);
  for(const [action,payload] of [
   ['assetTrashUnused',{confirm:false}],['assetUsage',{limit:'3'}],['assetUsage',{limit:-1}],
   ['assetRestore',{id:42}],['assetPurge',{id:''}],['assetTrashList',null],
  ])await assert.rejects(request(action,payload),/Invalid request/);
  assert.equal((await request('assetUsage')).count,1);
  assert.deepEqual(await request('assetTrashUnused'),{moved:1,bytes:3,missing:0});
  assert.equal((await request('assetUsage')).trashedItems[0].id,asset.id);
  assert.equal(await request('assetRestore',{id:asset.id}),true);
  assert.equal((await request('assetUsage')).count,1);
  await request('assetTrashUnused');
  assert.equal(await request('assetPurge',{id:asset.id}),true);
  assert.deepEqual(await request('assetTrashList'),[]);
 }finally{await client.close();rmSync(root,{recursive:true,force:true});}
});
test('database errors preserve only positive safe conflict counts and the original text', async () => {
  const worker = new Worker([
    "const { parentPort } = require('node:worker_threads');",
    "parentPort.on('message', ({id, action, payload}) => parentPort.postMessage(",
    "  action === 'close' ? {id} : { id, error: 'conflict', ...payload }));",
    "parentPort.postMessage({ready:true});"
  ].join('\n'), {eval:true});
  const client = new DatabaseClient(worker, () => {});
  try {
    for (const payload of [
      { conflictCount: 3 }, { clearedCount: 3 }, { conflictCount: 5, clearedCount: 2 }, {}
    ]) {
      await assert.rejects(client.request('restoreStudyEnabledBatch', payload), error => {
        assert.equal(error.message, 'conflict');
        assert.deepEqual({...error}, payload);
        return true;
      });
    }
    for (const value of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '3', true, {}, null]) {
      await assert.rejects(client.request('restoreStudyEnabledBatch', {
        conflictCount: value, clearedCount: value, unrelated: 'private'
      }), error => {
        assert.equal(error.message, 'conflict');
        assert.deepEqual({...error}, {});
        return true;
      });
    }
  } finally {
    await client.close();
  }
});
test('batch undo IPC presents the distinct total in both languages without adding its cleared subset', async () => {
  const handlers = new Map();
  const code = require('esbuild').buildSync({
    stdin: { contents: "export {registerMainRequests} from './src/app/main-requests'; export {setLocale} from './src/core/i18n';", resolveDir:process.cwd() },
    bundle:true, platform:'node', format:'cjs', packages:'external', write:false
  }).outputFiles[0].text;
  const compiled = {exports:{}};
  new Function('module','exports','require',code)(compiled,compiled.exports,name =>
    name==='electron' ? {ipcMain:{handle:(channel,fn)=>handlers.set(channel,fn)}} : name==='sharp' ? {} : require(name));
  const batch = 'restoreStudyEnabledBatch';
  let reason;
  compiled.exports.registerMainRequests({
    actions:{allowed:new Set([batch,'info'])}, windows:{isOurWindow:()=>true},
    worker:{call:async()=>{throw reason}}
  });
  const invoke = action => handlers.get('reading:request')({sender:{}},action,{});
  for (const [locale,text,suffix] of [
    ['zh-CN','卡片已清除算法数据，旧请求已失效。','冲突卡片数：3'],
    ['en','The card schedule has changed and cannot be undone.','Cards in conflict: 3']
  ]) {
    compiled.exports.setLocale(locale);
    for (const counts of [{conflictCount:3,clearedCount:2},{conflictCount:3},{clearedCount:3}]) {
      reason = Object.assign(Error(text),counts);
      await assert.rejects(invoke(batch),e=>e.message===text+' '+suffix);
      await assert.rejects(invoke('info'),e=>e===reason);
    }
    for (const counts of [{},{conflictCount:0},{clearedCount:1.5}]) {
      reason = Object.assign(Error(text),counts);
      await assert.rejects(invoke(batch),e=>e===reason);
    }
  }
});

test('Worker 仅接受已登记动作，拒绝继承名称和未知动作后仍能正常读取', async t=>{
 const {mkdtempSync,rmSync}=require('node:fs'),{tmpdir}=require('node:os'),{join,resolve}=require('node:path');
 const root=mkdtempSync(join(tmpdir(),'worker-actions-'));
 const worker=new Worker(resolve('dist/worker.cjs'),{workerData:{libraryDir:join(root,'library'),trashDir:join(root,'trash')}});
 const client=new DatabaseClient(worker,()=>{});
 t.after(async()=>{try{await client.close()}finally{rmSync(root,{recursive:true,force:true,maxRetries:3})}});
 await client.ready;
 const initial=await client.request('folders');
 for(const name of ['toString','constructor','missingAction'])
   await assert.rejects(client.request(name,{}),/无效的数据操作|Invalid data operation/i);
 assert.deepEqual(await client.request('folders'),initial);
});
