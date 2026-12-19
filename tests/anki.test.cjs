const {test}=require('node:test'),assert=require('node:assert/strict');
const {mkdtempSync,mkdirSync,readFileSync,readdirSync,rmSync,writeFileSync}=require('node:fs'),os=require('node:os'),{resolve,join}=require('node:path');
const {createHash}=require('node:crypto');
const {Repository,StudyService,importAsset,importAnkiExport,DEFAULT_SETTINGS,wrapFsrs6Scheduler}=require('../dist/storage-test.cjs');
// 官方调度器对照使用相同的间隔调整配置。
DEFAULT_SETTINGS.reviewFuzz=false;DEFAULT_SETTINGS.learningStepFuzz=false;DEFAULT_SETTINGS.loadBalance=false;
test('Anki import preserves original notes, media, FSRS memory and parameters, orphan history and idempotency',async()=>{
 const {DefaultScheduler}=await import('ts-fsrs'),now=Date.now(),parent=os.tmpdir();mkdirSync(parent,{recursive:true});const dir=mkdtempSync(join(parent,'anki-small-')),bundle=join(dir,'export'),media=join(dir,'media');mkdirSync(bundle);mkdirSync(media);
 const oracle=wrapFsrs6Scheduler(await DefaultScheduler({version:'FSRS-6',enableFuzz:false,desiredRetention:.85,maximumInterval:1000,enableShortTerm:false,learningSteps:[],relearningSteps:[],allowModelOverride:false}));
 const old=oracle.review({card:oracle.newCard({now:new Date(now-86400000*10)}),grade:4,now:new Date(now-86400000*10)}).card,cid=String(now-86400000*20),did='100';
 const save=(name,data)=>writeFileSync(join(bundle,name),JSON.stringify(data));
 save('objects.json',{collectionCreatedAt:1,profile:'fixture',today:100,dayCutoff:Math.floor(now/1000)+86400,decks:[{id:100,name:'父牌组',conf:1},{id:101,name:'父牌组::子牌组',conf:1}],deckConfigs:[{id:1,desiredRetention:.85,rev:{maxIvl:1000},new:{delays:[1,10]},lapse:{delays:[10]},fsrsParams6:[]}],models:[]});
 const filename='test.wav';writeFileSync(join(media,filename),Buffer.from('RIFFfixture'));const token=Buffer.from(filename).toString('base64url');
 save('manifest.json',{cards:1,reviews:2,mediaNames:[filename],reconstructedMemoryStates:0});
 const card={id:Number(cid),nid:2,mid:3,did:Number(did),ord:0,mod:Math.floor(now/1000),type:2,queue:2,due:99,ivl:old.scheduledDays,reps:old.reps,lapses:0,left:0,data:JSON.stringify({lrt:(now-86400000*10)/1000,s:old.stability,d:old.difficulty})};
 writeFileSync(join(bundle,'cards.jsonl'),JSON.stringify({card,noteId:2,modelId:3,title:'导入卡片',question:'问题 ![[anki-media:'+token+']]',answer:'答案',memory:{stability:old.stability,difficulty:old.difficulty},fields:{Front:'问题',Back:'答案'},tags:['保留'],rawQuestion:'问题',rawAnswer:'答案'})+'\n');
 writeFileSync(join(bundle,'reviews.jsonl'),[JSON.stringify({id:now-10000,cid:Number(cid),ease:4,type:1}),JSON.stringify({id:now-9999,cid:999,ease:0,type:4})].join('\n'));
 const repo=new Repository(join(dir,'target'));try{
  const f=repo.create({kind:'folder',title:'原文件夹'}).node,n=repo.create({kind:'topic',parentId:f.id,title:'原主题'}).node;repo.save({id:n.id,revision:0,content:'原内容',answer:''});
  const before=repo.getNode(n.id),report=importAnkiExport(repo,bundle,media);assert.equal(report.cards,1);assert.equal(report.history,2);assert.equal(report.linkedHistory,1);assert.equal(report.unlinkedHistory,1);assert.equal(report.media,1);assert.deepEqual(repo.getNode(n.id),before);
  const service=await StudyService.create(repo,()=>now),snapshot=service.start(),id='820'+cid,row=repo.query('SELECT * FROM review_cards WHERE node_id=?').get(id),state=JSON.parse(row.state);
  assert.equal(snapshot.item.id,id);assert.equal(state.stability,old.stability);assert.equal(state.difficulty,old.difficulty);assert.equal(state.reps,old.reps);assert.equal(row.review_deck_id,'review-deck:anki:810100');assert.equal(service.deckConfig('review-deck:anki:810101').effective.desiredRetention,.85);
  for(const preview of snapshot.item.preview){
   const expected=oracle.review({card:{...state,dueAt:new Date(state.dueAt),lastReviewAt:new Date(state.lastReviewAt)},grade:preview.rating,now:new Date(now)});
   const alignDay=ms=>{const d=new Date(ms);d.setHours(4,0,0,0);if(d.getTime()>ms)d.setDate(d.getDate()-1);return d.getTime();};
   assert.equal(preview.dueAt,expected.card.state===2?alignDay(expected.card.dueAt.getTime()):expected.card.dueAt.getTime());
  }
  const expectedAfterImport=oracle.review({card:{...state,dueAt:new Date(state.dueAt),lastReviewAt:new Date(state.lastReviewAt)},grade:4,now:new Date(now)}).card;
  const graded=service.grade({sessionId:snapshot.sessionId,token:snapshot.item.token,revision:snapshot.item.revision,rating:4});
  const afterImport=JSON.parse(repo.query('SELECT state FROM review_cards WHERE node_id=?').get(id).state);
  const q=Math.fround,quantize=(v,n,lo,hi)=>Math.min(hi,Math.max(lo,q(Math.round(q(q(v)*n))/n)));
  for(const key of ['stability','difficulty','state','reps','lapses','scheduledDays']){
    const expectedValue=key==='stability'?quantize(expectedAfterImport[key],10000,q(.001),36500):key==='difficulty'?quantize(expectedAfterImport[key],1000,1,10):expectedAfterImport[key];
    assert.equal(afterImport[key],expectedValue,'imported memory continues through FSRS: '+key);
  }
assert.equal(repo.query('SELECT algorithm_version FROM review_cards WHERE node_id=?').get(id).algorithm_version,'ts-fsrs/6.0.0:FSRS-6');service.undo();assert.equal(repo.query('SELECT state FROM review_cards WHERE node_id=?').get(id).state,row.state);
  assert.equal(importAnkiExport(repo,bundle,media).skipped,true);assert.equal(repo.query('SELECT count(*) n FROM anki_review_log').get().n,2);assert.equal(repo.query('PRAGMA integrity_check').get().integrity_check,'ok');
  const note=repo.getNode(id);
  repo.save({id,revision:note.revision,content:'本地改动 [缺失附件：'+filename+']',answer:note.answer});
  const extra={...JSON.parse(require('node:fs').readFileSync(join(bundle,'cards.jsonl'),'utf8')),card:{...card,id:Number(cid)+1,type:0,queue:0}};
  require('node:fs').appendFileSync(join(bundle,'cards.jsonl'),JSON.stringify(extra)+'\n');
  save('manifest.json',{cards:2,reviews:2,mediaNames:[filename],reconstructedMemoryStates:0});
  importAnkiExport(repo,bundle,media,true);
  importAnkiExport(repo,bundle,media,true);
  assert.match(repo.getNode(id).content,/^本地改动 !\[\[asset:/);
  assert.equal(repo.getNode('820'+extra.card.id).kind,'cloze');
  assert.equal(repo.query('SELECT state FROM review_cards WHERE node_id=?').get(id).state,row.state);
  assert.equal(repo.query('SELECT count(*) n FROM anki_review_log').get().n,2);
  const workload=await service.simulateWorkload(null);
  assert.equal(workload.cards,2);
  assert.equal(workload.historyCount,1);
  assert.ok(workload.results.every(result=>result.total>=2));
  assert.deepEqual(await service.simulateWorkload(null),workload);
 }finally{repo.close();}
});

test('failed Anki import rolls back new assets and preserves existing files before retry',()=>{
 const root=mkdtempSync(join(os.tmpdir(),'anki-rollback-'));
 const bundle=join(root,'export'),media=join(root,'media');
 mkdirSync(bundle);mkdirSync(media);
 const db=new Repository(join(root,'library'));
 try{
  const original=Buffer.from('existing asset'),newBytes=Buffer.from('new asset'),existingFile=Buffer.from('existing unregistered file');
  const assetId=bytes=>createHash('sha256').update(bytes).digest('hex');
  const write=(name,value)=>writeFileSync(join(media,name),value);
  write('original.wav',original);write('alias.mp3',original);write('new.mp3',newBytes);write('preexisting.mp3',existingFile);
  const registered=importAsset(db,join(media,'original.wav'));
  const assets=join(db.dataDir,'assets');
  const preserved=assetId(existingFile)+'.mp3';
  writeFileSync(join(assets,preserved),existingFile);
  const files=()=>readdirSync(assets).sort();
  const before=files();
  const objects={collectionCreatedAt:1,profile:'rollback',today:0,dayCutoff:123456,decks:[{id:100,name:'Deck',conf:9}],deckConfigs:[]};
  const writeObjects=()=>writeFileSync(join(bundle,'objects.json'),JSON.stringify(objects));
  writeObjects();
  writeFileSync(join(bundle,'manifest.json'),JSON.stringify({cards:0,reviews:0,mediaNames:['alias.mp3','new.mp3','preexisting.mp3'],reconstructedMemoryStates:0}));
  for(const name of ['cards.jsonl','reviews.jsonl'])writeFileSync(join(bundle,name),'');
  assert.throws(()=>importAnkiExport(db,bundle,media,true),/Anki.*选项预设/);
  assert.equal(db.getNode('810100'),null);
  assert.equal(db.query('SELECT count(*) n FROM anki_sources').get().n,0);
  assert.equal(db.query('SELECT count(*) n FROM assets').get().n,1);
  assert.deepEqual(files(),before);
  assert.deepEqual({...db.getAsset(registered.id)},registered);
  assert.deepEqual(readFileSync(join(assets,preserved)),existingFile);
  assert.deepEqual(readFileSync(join(assets,registered.relativePath)),original);
  objects.deckConfigs=[{id:9}];writeObjects();
  const report=importAnkiExport(db,bundle,media,true);
  assert.equal(report.decks,1);assert.equal(report.media,3);
  assert.equal(db.getNode('810100').title,'Deck');
  assert.equal(db.query('SELECT count(*) n FROM assets').get().n,3);
  assert.deepEqual(readFileSync(join(assets,db.getAsset(assetId(newBytes)).relativePath)),newBytes);
  assert.deepEqual(files(),[...before,assetId(newBytes)+'.mp3'].sort());
  assert.equal(importAnkiExport(db,bundle,media,true).media,3);
  assert.equal(db.query('SELECT count(*) n FROM assets').get().n,3);
 }finally{db.close();rmSync(root,{recursive:true,force:true});}
});
