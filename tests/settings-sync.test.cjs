const test=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {
  Repository,StudyService,DEFAULT_SETTINGS,
  SYNC_SETTING_KEYS,isSyncSettingKey,normalizeIncomingSetting,settingsHash,validateSettingsSnapshot,
  createSyncHttpServer,createSyncRequestVerifier,syncPeerPost,
}=require('../dist/storage-test.cjs');

test('挂载设置版本链使用桌面同步字段及默认值', () => {
  const defaults = require('../core-rs/crates/kn-storage-v48/src/synced_defaults.json');
  assert.deepEqual(defaults, Object.fromEntries(SYNC_SETTING_KEYS.map(key => [key, DEFAULT_SETTINGS[key]])));
});

const dirs=[];
function repo(){
  const dir=mkdtempSync(join(tmpdir(),'kasaneri-settings-sync-'));
  dirs.push(dir);
  return new Repository(join(dir,'library'),join(dir,'trash'));
}
test.after(()=>{for(const dir of dirs)try{rmSync(dir,{recursive:true,force:true});}catch{}});

function exchange(a,b,devA='dev-a',devB='dev-b'){
  const fromA=a.exportSyncedSettings(devA);
  const resB=b.receiveSyncedSettings(fromA,'peer-a',devB);
  const fromB=b.exportSyncedSettings(devB);
  const resA=a.receiveSyncedSettings(fromB,'peer-b',devA);
  return {resA,resB};
}

test('settings metadata only records changed synced keys in transaction and ignores migrations & local UI keys',async()=>{
  const db=repo();
  try{
    // Simulate legacy DB before StudyService.create migrations
    db.setSetting('studySettings',{desiredRetention:0.9,enableShortTerm:false,leechThreshold:8});
    const service=await StudyService.create(db,()=>10000);
    // Legacy migrations inside StudyService.create must NOT pollute settings_meta
    assert.equal(db.query('SELECT count(*) n FROM settings_meta').get().n,0);

    // Changing only local/UI/temp keys writes ZERO rows to settings_meta
    const c1=service.config();
    assert.equal(c1.settings.confirmTodoReset,true);
    assert.equal(c1.settings.confirmBatchTodoReset,true);
    await service.saveConfig({
      settings:{
        ...c1.settings,
        fontSize:20,
        fontFamily:'Microsoft YaHei UI',
        letterSpacing:1.5,
        customCss:'body{color:red}',
        showHardRating:true,
        showEasyRating:true,
        confirmDelete:true,
        confirmTodoReset:false,
        confirmBatchTodoReset:false,
        audioAutoplay:true,
        defaultFolderName:'自定义默认',
        todayExtraNew:15,
        todayExtraReview:30,
      },
      shortcuts:c1.shortcuts,
    });
    assert.equal(db.query('SELECT count(*) n FROM settings_meta').get().n,0);

    // Changing two synced keys records exactly those two rows
    const c2=service.config();
    assert.equal(c2.settings.fontFamily,'Microsoft YaHei UI');
    assert.equal(c2.settings.letterSpacing,1.5);
    assert.equal(c2.settings.confirmTodoReset,false);
    assert.equal(c2.settings.confirmBatchTodoReset,false);
    await service.saveConfig({
      settings:{...c2.settings,desiredRetention:0.86,readingLaterDays:3},
      shortcuts:c2.shortcuts,
    });
    const rows=db.query('SELECT key,updated_at,device_id,value_hash FROM settings_meta ORDER BY key').all();
    assert.deepEqual(rows.map(r=>r.key),['desiredRetention','readingLaterDays']);
    assert.equal(rows[0].value_hash,settingsHash(0.86));
    assert.equal(rows[1].value_hash,settingsHash(3));
    assert.ok(rows[0].device_id.length>0);
  }finally{db.close();}
});

test('first sync, sequential edits, idempotency, and deck overrides stay local',async()=>{
  const a=repo(),b=repo();
  let now=20000;
  try{
    const sa=await StudyService.create(a,()=>now);
    const sb=await StudyService.create(b,()=>now);
    const deckA=a.create({kind:'folder',title:'牌组A'}).node;
    const deckB=b.create({kind:'folder',title:'牌组B'}).node;
    await sa.hierarchyChanged();
    await sb.hierarchyChanged();

    // Local deck overrides on both devices
    await sa.saveDeckConfig({folderId:deckA.id,overrides:{desiredRetention:0.82,newPerDay:12}});
    await sb.saveDeckConfig({folderId:deckB.id,overrides:{desiredRetention:0.94,reviewPerDay:80}});

    // First sync: A modifies global default review & reading settings, B is untouched default
    const cfgA=sa.config();
    await sa.saveConfig({
      settings:{...cfgA.settings,desiredRetention:0.88,newPerDay:25,readingPerDay:10,readingLaterDays:2,dayStartHour:5},
      shortcuts:cfgA.shortcuts,
    });
    const r1=exchange(a,b);
    assert.equal(r1.resB.conflicts.length,0);
    assert.equal(r1.resA.conflicts.length,0);
    assert.deepEqual(r1.resB.applied.sort(),['dayStartHour','desiredRetention','newPerDay','readingLaterDays','readingPerDay']);
    await sb.reloadSettings(false);
    assert.equal(sb.config().settings.desiredRetention,0.88);
    assert.equal(sb.config().settings.newPerDay,25);
    assert.equal(sb.config().settings.readingPerDay,10);
    assert.equal(sb.config().settings.readingLaterDays,2);
    assert.equal(sb.config().settings.dayStartHour,5);

    // Deck overrides must remain strictly local
    assert.equal(sa.deckConfig(deckA.id).overrides.desiredRetention,0.82);
    assert.equal(sb.deckConfig(deckB.id).overrides.desiredRetention,0.94);
    assert.equal(sb.deckConfig(deckB.id).effective.newPerDay,25);

    // Repeated sync is a pure idempotent no-op
    const rRepeat=exchange(a,b);
    assert.equal(rRepeat.resA.applied.length,0);
    assert.equal(rRepeat.resB.applied.length,0);
    assert.equal(rRepeat.resA.conflicts.length,0);
    assert.equal(rRepeat.resB.conflicts.length,0);

    // Sequential edit on B fast-forwards cleanly back to A without conflict
    now+=5000;
    const cfgB=sb.config();
    await sb.saveConfig({settings:{...cfgB.settings,desiredRetention:0.91},shortcuts:cfgB.shortcuts});
    const r2=exchange(b,a,'dev-b','dev-a');
    assert.equal(r2.resB.conflicts.length,0);
    assert.deepEqual(r2.resB.applied,['desiredRetention']);
    await sa.reloadSettings(false);
    assert.equal(sa.config().settings.desiredRetention,0.91);
  }finally{a.close();b.close();}
});

test('concurrent conflicting edits keep both sides until user chooses and converge after resolution',async()=>{
  const a=repo(),b=repo();
  let now=30000;
  try{
    const sa=await StudyService.create(a,()=>now);
    const sb=await StudyService.create(b,()=>now);
    // Establish shared baseline
    await sa.saveConfig({settings:{...sa.config().settings,desiredRetention:0.88,reviewOrder:'due'},shortcuts:sa.config().shortcuts});
    exchange(a,b);
    await sb.reloadSettings(false);

    // Offline concurrent edits to different values on desiredRetention & reviewOrder,
    // plus concurrent edits to the SAME value on learningSteps (should NOT conflict!)
    now+=1000;
    await sa.saveConfig({
      settings:{...sa.config().settings,desiredRetention:0.84,reviewOrder:'intervals',learningSteps:['2m','15m']},
      shortcuts:sa.config().shortcuts,
    });
    now+=500;
    await sb.saveConfig({
      settings:{...sb.config().settings,desiredRetention:0.93,reviewOrder:'ease',learningSteps:['2m','15m']},
      shortcuts:sb.config().shortcuts,
    });

    const first=exchange(a,b);
    assert.deepEqual(first.resB.conflicts.map(c=>c.key).sort(),['desiredRetention','reviewOrder']);
    assert.deepEqual(first.resA.conflicts.map(c=>c.key).sort(),['desiredRetention','reviewOrder']);
    // Neither side was silently overwritten
    assert.equal(a.listSettingsConflicts().length,2);
    assert.equal(b.listSettingsConflicts().length,2);
    assert.equal(a.getSetting('studySettings').desiredRetention,0.84);
    assert.equal(b.getSetting('studySettings').desiredRetention,0.93);
    // Same-value key converged with zero conflict
    assert.ok(!a.listSettingsConflicts().some(c=>c.key==='learningSteps'));
    assert.ok(!b.listSettingsConflicts().some(c=>c.key==='learningSteps'));

    // User on A picks 'remote' (0.93) for desiredRetention and 'local' ('intervals') for reviewOrder
    now+=2000;
    a.resolveSettingsConflict('desiredRetention','remote',now,'dev-a');
    a.resolveSettingsConflict('reviewOrder','local',now,'dev-a');
    await sa.reloadSettings(false);
    assert.equal(a.listSettingsConflicts().length,0);
    assert.equal(sa.config().settings.desiredRetention,0.93);
    assert.equal(sa.config().settings.reviewOrder,'intervals');

    // Syncing A -> B propagates both resolutions and clears B's conflicts cleanly
    const second=exchange(a,b);
    assert.equal(second.resB.conflicts.length,0);
    assert.equal(second.resA.conflicts.length,0);
    assert.equal(b.listSettingsConflicts().length,0);
    await sb.reloadSettings(false);
    assert.equal(sb.config().settings.desiredRetention,0.93);
    assert.equal(sb.config().settings.reviewOrder,'intervals');

    // Next sync round is completely quiet
    const third=exchange(a,b);
    assert.equal(third.resA.applied.length,0);
    assert.equal(third.resB.applied.length,0);
  }finally{a.close();b.close();}
});

test('whitelist rejection, invalid values, hash mismatch, and FSRS version/weights joint constraint',async()=>{
  const db=repo();
  try{
    assert.equal(isSyncSettingKey('fontSize'),false);
    assert.equal(isSyncSettingKey('theme'),false);
    assert.equal(isSyncSettingKey('customCss'),false);
    assert.equal(isSyncSettingKey('todayExtraNew'),false);
    assert.equal(isSyncSettingKey('todayExtraReview'),false);
    assert.equal(isSyncSettingKey('todayExtraDay'),false);
    assert.equal(isSyncSettingKey('syncSecret'),false);
    assert.equal(isSyncSettingKey('desiredRetention'),true);
    assert.equal(isSyncSettingKey('dayStartHour'),true);

    assert.throws(()=>normalizeIncomingSetting('fontSize',20));
    assert.throws(()=>normalizeIncomingSetting('desiredRetention',0.2));
    assert.throws(()=>validateSettingsSnapshot({
      key:'desiredRetention',value:0.85,updatedAt:100,deviceId:'d1',valueHash:'bad-hash',ancestors:[],
    }));

    const service=await StudyService.create(db,()=>40000);
    const badBatch=[
      {key:'fontSize',value:28,updatedAt:500,deviceId:'x',valueHash:settingsHash(28),ancestors:[]},
      {key:'todayExtraNew',value:99,updatedAt:500,deviceId:'x',valueHash:settingsHash(99),ancestors:[]},
      {key:'desiredRetention',value:9.9,updatedAt:500,deviceId:'x',valueHash:settingsHash(9.9),ancestors:[]},
      {key:'desiredRetention',value:0.85,updatedAt:500,deviceId:'x',valueHash:'tampered',ancestors:[]},
      {key:'unknownKey',value:1,updatedAt:500,deviceId:'x',valueHash:settingsHash(1),ancestors:[]},
    ];
    const res=db.receiveSyncedSettings(badBatch,'peer-bad','dev-local');
    assert.equal(res.rejected,5);
    assert.equal(res.applied.length,0);
    assert.equal(service.config().settings.fontSize,DEFAULT_SETTINGS.fontSize);

    // Joint constraint: local has FSRS-6 with 21 custom weights; remote switches fsrsVersion to FSRS-7 without clearing weights
    const weights21=Array.from({length:21},(_,i)=>0.5+i*0.05);
    await service.saveConfig({settings:{...service.config().settings,fsrsVersion:'FSRS-6',fsrsWeights:weights21},shortcuts:service.config().shortcuts});
    const incomingFsrs7=[{
      key:'fsrsVersion',value:'FSRS-7',updatedAt:45000,deviceId:'peer-7',valueHash:settingsHash('FSRS-7'),ancestors:[],
    }];
    const joint=db.receiveSyncedSettings(incomingFsrs7,'peer-7','dev-local');
    assert.equal(joint.applied.length,0);
    assert.equal(joint.conflicts.length,1);
    assert.equal(joint.conflicts[0].key,'fsrsVersion');
    // StudyService still reloads cleanly without crashing
    await service.reloadSettings(false);
    assert.equal(service.config().settings.fsrsVersion,'FSRS-6');

    // Resolving fsrsVersion to 'remote' ('FSRS-7') automatically clears incompatible FSRS-6 weights
    db.resolveSettingsConflict('fsrsVersion','remote',46000,'dev-local');
    await service.reloadSettings(false);
    assert.equal(service.config().settings.fsrsVersion,'FSRS-7');
    assert.deepEqual(service.config().settings.fsrsWeights,[]);
  }finally{db.close();}
});

test('HMAC /sync/settings HTTP endpoint advertises capability and exchanges settings bidirectionally',async()=>{
  const a=repo(),b=repo();
  const dir=mkdtempSync(join(tmpdir(),'kasaneri-settings-http-'));
  dirs.push(dir);
  const sa=await StudyService.create(a,()=>50000);
  const sb=await StudyService.create(b,()=>50000);
  const secret='settings-sync-secret';
  const verify=createSyncRequestVerifier(join(dir,'verify.sqlite'));
  const callB=async(action,payload)=>{
    if(action==='syncSettingsExport')return b.exportSyncedSettings(payload?.deviceId);
    if(action==='syncSettingsReceive'){
      const res=b.receiveSyncedSettings(payload?.snapshots||[],String(payload?.peer||''),payload?.deviceId);
      if(res.applied.length)await sb.reloadSettings(false);
      return res;
    }
    throw Error('unexpected action '+action);
  };
  const server=createSyncHttpServer({
    contentSync:true,passphrase:()=>secret,verify,waitForDatabase:async()=>{},call:callB,
    getVersion:()=>'1.211.0',deviceId:'dev-b',promoteLegacyDecisions:async()=>{},
    writeConflicts:async()=>{},onError:err=>{throw err;},
  });
  await new Promise(resolve=>server.listen({port:0,host:'127.0.0.1'},resolve));
  try{
    const {port}=server.address();
    const post=syncPeerPost(`127.0.0.1:${port}`,secret);
    const ping=await post('/sync/ping',{});
    assert.equal(ping.settingsSync,1);

    // Wrong secret is rejected with 401
    await assert.rejects(()=>syncPeerPost(`127.0.0.1:${port}`,'wrong')('/sync/settings',{snapshots:[]}),err=>err.status===401);

    // A sets desiredRetention=0.87, B sets readingLaterDays=5 -> single /sync/settings exchange converges both!
    await sa.saveConfig({settings:{...sa.config().settings,desiredRetention:0.87},shortcuts:sa.config().shortcuts});
    await sb.saveConfig({settings:{...sb.config().settings,readingLaterDays:5},shortcuts:sb.config().shortcuts});
    const reply=await post('/sync/settings',{snapshots:a.exportSyncedSettings('dev-a'),peer:'win-a'});
    assert.deepEqual(reply.received.applied,['desiredRetention']);
    const appliedOnA=a.receiveSyncedSettings(reply.snapshots,'127.0.0.1','dev-a');
    assert.deepEqual(appliedOnA.applied,['readingLaterDays']);
    await sa.reloadSettings(false);

    assert.equal(sa.config().settings.desiredRetention,0.87);
    assert.equal(sa.config().settings.readingLaterDays,5);
    assert.equal(sb.config().settings.desiredRetention,0.87);
    assert.equal(sb.config().settings.readingLaterDays,5);
  }finally{
    server.close();
    a.close();
    b.close();
  }
});

test('export device id, corrupt conflict rows, settingChoice tokens and error semantics stay intact',async()=>{
  const a=repo(),b=repo();
  let now=60000;
  try{
    const sa=await StudyService.create(a,()=>now);
    const sb=await StudyService.create(b,()=>now);
    // 仅存 studySettings 的旧库：首次导出生成并持久化设备号
    const cfg=sa.config();
    await sa.saveConfig({settings:{...cfg.settings,desiredRetention:0.88},shortcuts:cfg.shortcuts});
    a.query('DELETE FROM settings_meta').run();
    a.query("DELETE FROM settings WHERE key='settingsLocalDeviceId'").run();
    const exported=a.exportSyncedSettings();
    const item=exported.find(s=>s.key==='desiredRetention');
    assert.ok(item&&/^[a-f0-9]{32}$/.test(item.deviceId));
    const storedDevice=a.getSetting('settingsLocalDeviceId');
    assert.equal(storedDevice,item.deviceId);
    assert.equal(a.exportSyncedSettings()[0].deviceId,item.deviceId);
    // 建立共同基线后离线分叉
    exchange(a,b,'dev-a','dev-b');
    await sb.reloadSettings(false);
    now+=1000;
    await sa.saveConfig({settings:{...sa.config().settings,desiredRetention:0.84},shortcuts:sa.config().shortcuts});
    now+=500;
    await sb.saveConfig({settings:{...sb.config().settings,desiredRetention:0.93},shortcuts:sb.config().shortcuts});
    const first=exchange(a,b,'dev-a','dev-b');
    const [conflict]=a.listSettingsConflicts().filter(c=>c.key==='desiredRetention');
    assert.ok(conflict&&first.resA.conflicts.length===1);
    // 损坏 JSON、非同步键与无效远端快照都跳过，有效冲突仍列出
    a.query("INSERT INTO settings(key,value) VALUES('settingsSyncConflict:broken','{bad')").run();
    a.setSetting('settingsSyncConflict:prerequisiteReadingDays',{key:'prerequisiteReadingDays',remote:{key:'prerequisiteReadingDays',value:5}});
    a.setSetting('settingsSyncConflict:fontSize',{key:'fontSize',remote:{key:'fontSize',value:28,updatedAt:1,deviceId:'x',valueHash:'bad',ancestors:[]}});
    assert.deepEqual(a.listSettingsConflicts().map(c=>c.key),['desiredRetention']);
    assert.throws(()=>a.resolveSettingsConflict('settingChoice:'+'0'.repeat(64),'local',now,'dev-a'),/设置冲突已变化/);
    assert.throws(()=>a.resolveSettingsConflict('fontSize','local',now,'dev-a'),/无效的设置冲突选择/);
    assert.throws(()=>a.resolveSettingsConflict('desiredRetention','both',now,'dev-a'),/无效的设置冲突选择/);
    now+=2000;
    const resolved=a.resolveSettingsConflict(conflict.choiceKey,'remote',now,'dev-a');
    assert.equal(resolved.value,0.93);
    assert.equal(a.getSetting('settingsLocalDeviceId'),storedDevice);
    assert.ok(!a.listSettingsConflicts().some(c=>c.key==='desiredRetention'));
    assert.throws(()=>a.resolveSettingsConflict('desiredRetention','local',now,'dev-a'),/设置冲突不存在或已解决/);
    await sa.reloadSettings(false);
    assert.equal(sa.config().settings.desiredRetention,0.93);
  }finally{a.close();b.close();}
});
