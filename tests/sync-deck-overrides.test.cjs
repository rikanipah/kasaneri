const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join,resolve}=require('node:path');
const {Repository,StudyService,migrateNodePriorityV48,settingsHash}=require(resolve('dist/storage-test.cjs'));
const deck='review-deck:default';

async function pair(run,legacy=false){
  const dir=mkdtempSync(join(tmpdir(),'deck-override-sync-'));
  const dbs=[];
  try{
    const [a,b]=await Promise.all(['A','B'].map(async device=>{
      const path=join(dir,device);
      if(!legacy){
        const prior=new Repository(path);
        try{prior.setSetting('seedLibraryV2',true);migrateNodePriorityV48(prior);}finally{prior.close();}
      }
      const db=new Repository(path);
      dbs.push(db);
      db.localSettingsDeviceId(device);
      const service=await StudyService.create(db);
      return {db,sync:db.deckSync,service,
        save:overrides=>service.saveDeckConfig({folderId:deck,overrides}),
        read:async()=>{await service.reloadSettings(false);return service.deckConfig(deck);}};
    }));
    await run(a,b);
  }finally{
    for(const db of dbs)db.close();
    rmSync(dir,{recursive:true,force:true});
  }
}

test('首次同步、同牌组并行设置、选择对端、重复接收、恢复继承',()=>pair(async(a,b)=>{
  assert.deepEqual(a.sync.snapshots(),[]);
  await a.save({newPerDay:11});
  const base=a.sync.snapshots();
  assert.equal(b.sync.receive(base).applied.length,1);
  assert.equal((await b.read()).effective.newPerDay,11);
  await a.save({newPerDay:22});
  await b.save({desiredRetention:0.82});
  const A=a.sync.snapshots(), B=b.sync.snapshots();
  assert.equal(a.sync.receive(B).conflicts.length,1);
  assert.equal(b.sync.receive(A).conflicts.length,1);
  assert.equal((await a.read()).effective.newPerDay,22);
  const [conflict]=a.db.listSettingsConflicts();
  assert.equal(conflict.local.value.newPerDay,22);
  assert.equal(conflict.remote.value.desiredRetention,0.82);
  assert.ok(conflict.deckTitle);
  a.db.resolveSettingsConflict(conflict.key,'remote');
  assert.equal((await a.read()).effective.desiredRetention,0.82);
  assert.equal(b.sync.receive(a.sync.snapshots()).applied.length,1);
  assert.deepEqual(b.db.listSettingsConflicts(),[]);
  assert.equal(b.sync.receive(A).applied.length,0);
  await a.save(null);
  const reset=a.sync.snapshots();
  assert.equal(reset[0].value,null);
  b.sync.receive(reset);
  assert.equal((await b.read()).effective.desiredRetention,b.service.config().settings.desiredRetention);
  assert.deepEqual(b.sync.receive(reset),{applied:[],conflicts:[],skipped:1,rejected:0});
}));

test('取消覆盖与并行修改、旧弹窗拒绝、保留本机、冲突回传',()=>pair(async(a,b)=>{
  await a.save({newPerDay:4});
  b.sync.receive(a.sync.snapshots());await b.read();
  await a.save(null);await b.save({newPerDay:7});
  const batch=b.sync.snapshots();
  a.sync.receive(batch);a.sync.receive(batch);
  const list=a.sync.list();
  assert.equal(list.length,1);
  assert.equal(list[0].local.value,null);
  await a.save({newPerDay:9});
  assert.throws(()=>a.db.resolveSettingsConflict(list[0].key,'remote'));
  const [fresh]=a.sync.list();
  assert.notEqual(fresh.key,list[0].key);
  a.db.resolveSettingsConflict(fresh.key,'local');
  b.sync.receive(a.sync.snapshots());
  assert.equal((await b.read()).effective.newPerDay,9);
  assert.equal(a.sync.receive(batch).conflicts.length,0);
}));

test('未匹配的牌组、坏哈希、错误模型参数、非牌组键不覆盖目标',()=>pair(async(a,b)=>{
  await a.save({newPerDay:3});
  const [item]=a.sync.snapshots();
  const value={fsrsVersion:'FSRS-7',fsrsWeights:[1]};
  assert.equal(b.sync.receive([{...item,key:'deckOverrides:review-deck:missing'}]).skipped,1);
  for(const bad of [{...item,key:'theme'},{...item,valueHash:'bad'},{...item,value,valueHash:settingsHash(value)}]){
    assert.equal(b.sync.receive([bad]).rejected,1);
  }
  assert.deepEqual(b.sync.snapshots(),[]);
  assert.throws(()=>b.sync.receive([item,item]));
  assert.deepEqual(b.sync.snapshots(),[]);
}));

test('旧布局不导出、不套用牌组快照，全局设置仍按旧路径交换',()=>pair(async(a,b)=>{
  const folder=a.db.create({kind:'folder',title:'旧目录'}).node;
  await a.service.hierarchyChanged();
  await a.service.saveDeckConfig({folderId:folder.id,overrides:{newPerDay:3}});
  assert.deepEqual(a.sync.snapshots(),[]);
  const cfg=a.service.config();
  await a.service.saveConfig({...cfg,settings:{...cfg.settings,newPerDay:7}});
  assert.ok(b.db.receiveSyncedSettings(a.db.exportSyncedSettings()).applied.includes('newPerDay'));
  assert.deepEqual(a.sync.list(),[]);
},true));

test('双端独立修改为同值后再次改动可快进，相反裁决会再次分叉',()=>pair(async(a,b)=>{
  await a.save({newPerDay:13});
  await b.save({newPerDay:13});
  const left=a.sync.snapshots(),right=b.sync.snapshots();
  assert.equal(a.sync.receive(right).conflicts.length,0);
  assert.equal(b.sync.receive(left).conflicts.length,0);
  await b.save({newPerDay:15});
  assert.equal(a.sync.receive(b.sync.snapshots()).applied.length,1);
  await a.read();
  await a.save({newPerDay:11});
  await b.save({newPerDay:10});
  a.sync.receive(b.sync.snapshots());
  b.sync.receive(a.sync.snapshots());
  a.db.resolveSettingsConflict(a.sync.list()[0].key,'local');
  b.db.resolveSettingsConflict(b.sync.list()[0].key,'local');
  assert.equal(a.sync.receive(b.sync.snapshots()).conflicts.length,1);
  assert.equal(b.sync.receive(a.sync.snapshots()).conflicts.length,1);
  assert.equal((await a.read()).effective.newPerDay,11);
  assert.equal((await b.read()).effective.newPerDay,10);
}));

test('只覆盖权重时继承当前模型，父级和全局切换遇到不兼容权重均回滚',()=>pair(async(a,b)=>{
  const weights=Array.from({length:21},(_,i)=>0.5+i*0.05);
  await a.save({fsrsWeights:weights});
  const batch=a.sync.snapshots();
  assert.equal(b.sync.receive(batch).applied.length,1);
  const cfg=await b.read();
  assert.equal(cfg.effective.fsrsVersion,'FSRS-6');
  assert.deepEqual(cfg.overrides.fsrsWeights,weights);
  const version={key:'fsrsVersion',value:'FSRS-7',updatedAt:1000,deviceId:'other',
    valueHash:settingsHash('FSRS-7'),ancestors:[]};
  assert.throws(()=>b.db.receiveSyncedSettings([version]),/FSRS/);
  assert.equal((await b.read()).effective.fsrsVersion,'FSRS-6');
  assert.equal(b.db.exportSyncedSettings().some(v=>v.key==='fsrsVersion'),false);

  const parent=b.db.zones.createContainer('review','父牌组');
  const child=b.db.zones.createContainer('review','子牌组',parent);
  await b.service.hierarchyChanged();
  await b.service.saveDeckConfig({folderId:child,overrides:{fsrsWeights:weights}});
  const incoming={key:'deckOverrides:'+parent,value:{fsrsVersion:'FSRS-7'},updatedAt:1100,deviceId:'other',
    valueHash:settingsHash({fsrsVersion:'FSRS-7'}),ancestors:[]};
  assert.throws(()=>b.sync.receive([incoming]),/FSRS/);
  assert.equal(b.sync.snapshots().some(v=>v.key===incoming.key),false);
  assert.equal(b.service.deckConfig(child).effective.fsrsVersion,'FSRS-6');
}));

test('旧牌组仅在本地过滤废弃字段，保留有效值及来源，拒绝网络夹带和未知字段', () => pair(async (a,b) => {
  const old = { masteryReps: 9, prerequisiteReadingDays: 97, readingPerDay: 0,
    buryNew: false, buryReview: true, buryLearning: false };
  const put = value => a.db.query('INSERT OR REPLACE INTO deck_settings(folder_id,overrides,updated_at) VALUES(?,?,?)')
    .run(deck, JSON.stringify(value), 100);
  put(old);
  assert.deepEqual(a.sync.snapshots(), []);
  const active = { desiredRetention: 0.88, prerequisiteReviewDays: 6 };
  const mixed = { ...old, ...active, readingPerDay: null };
  put(mixed);
  const [first] = a.sync.snapshots();
  assert.deepEqual(first.value, active);
  assert.deepEqual(JSON.parse(a.db.query('SELECT overrides FROM deck_settings WHERE folder_id=?').get(deck).overrides), mixed);
  for (const key of Object.keys(old)) {
    const value = { ...active, [key]: old[key] };
    assert.equal(b.sync.receive([{ ...first, value, valueHash: settingsHash(value) }]).rejected, 1);
  }
  assert.deepEqual(b.sync.snapshots(), []);
  assert.equal(b.sync.receive([first]).applied.length, 1);
  assert.equal(b.sync.receive([first]).skipped, 1);
  assert.deepEqual((await b.read()).overrides, active);
  put(active);
  assert.deepEqual(a.sync.snapshots(), [first]);
  for (const invalid of [{ unexpected: true }, { fsrsVersion: 'FSRS-7', fsrsWeights: [1] }, { desiredRetention: 999 }]) {
    put({ ...mixed, ...invalid });
    assert.throws(() => a.sync.snapshots());
  }
  put(mixed);
  assert.deepEqual(a.sync.snapshots(), [first]);
}));


test('kn-triple-settings：真实库中同牌组三端分叉一次选定，过期列表和重复传输不能覆盖',()=>pair(async(a,b)=>{
  await a.save({newPerDay:11});
  b.sync.receive(a.sync.snapshots());await b.read();
  await a.save({newPerDay:21});await b.save({newPerDay:31});
  const [tablet]=b.sync.snapshots();
  const [stale]=a.sync.receive([tablet],'平板').conflicts;
  const value={newPerDay:41};
  const phone={...tablet,deviceId:'phone',value,valueHash:settingsHash(value)};
  const [candidate]=a.sync.receive([phone],'手机').conflicts;
  assert.equal(a.db.listSettingsConflicts().length,2);
  assert.throws(()=>a.db.resolveSettingsConflict(stale.key,'remote'));
  assert.equal((await a.read()).effective.newPerDay,21);
  a.db.resolveSettingsConflict(candidate.key,'remote');
  assert.equal((await a.read()).effective.newPerDay,41);
  assert.deepEqual(a.db.listSettingsConflicts(),[]);
  for(const item of [phone,tablet]) assert.equal(a.sync.receive([item]).skipped,1);
  assert.equal(b.sync.receive(a.sync.snapshots()).applied.length,1);
  assert.equal((await b.read()).effective.newPerDay,41);
  assert.deepEqual(a.db.listSettingsConflicts(),[]);
}));
