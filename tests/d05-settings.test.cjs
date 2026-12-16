const test = require('node:test');
const assert = require('node:assert/strict');
const {mkdtempSync, rmSync} = require('node:fs');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {Repository, StudyService, DEFAULT_SETTINGS, SYNC_SETTING_KEYS, settingsHash,
  migrateTodoAlgorithmV48, normalizeSettings} = require('../dist/storage-test.cjs');

const retired = ['prerequisiteReadingDays','masteryReps','priorityRatio','studyMode','fsrsPerCycle','readingPerCycle'];
const obsolete = Object.fromEntries(retired.map(key => [key, {invalid:true}]));
const now = +new Date(2026,11,15,12);
function upgraded(t, seed = () => {}) {
  const dir = mkdtempSync(join(tmpdir(),'d05-'));
  let db = new Repository(dir);
  t.after(() => { db.close(); rmSync(dir, {recursive:true,force:true}); });
  db.setSetting('studySettings', {...obsolete, readingPerDay:null});
  seed(db);
  assert.equal(migrateTodoAlgorithmV48(db, now), true);
  db.close();
  db = new Repository(dir);
  assert.equal(db.ascendingTodoPriority,true);
  return db;
}
test('D05 invalid retired values cannot block migration, startup, or current settings validation', async t => {
  const db = upgraded(t);
  const study = await StudyService.create(db,()=>now);
  for(const cfg of [DEFAULT_SETTINGS, normalizeSettings(obsolete), study.config().settings]){
    for (const key of retired) assert.equal(Object.hasOwn(cfg,key),false,key);
    assert.equal(cfg.readingPerDay,null);
  }
  assert.throws(()=>normalizeSettings({...obsolete,readingPerDay:-1}));
  assert.deepEqual(db.getSetting('studySettings'),{...obsolete,readingPerDay:null});
  const config = study.config();
  await study.saveConfig({...config,settings:{...config.settings,...obsolete,readingPerDay:0}});
  assert.equal(study.config().settings.readingPerDay,0);
  for (const key of retired) assert.equal(Object.hasOwn(db.getSetting('studySettings'),key),false);
});
test('D05 mixed sync silently drops old keys, still validates live keys and preserves old conflict evidence', t => {
  const db = upgraded(t);
  const remote = {key:'readingPerDay',value:1,valueHash:settingsHash(1),updatedAt:10,deviceId:'peer',ancestors:[]};
  const old = retired.map(key=>({key,value:obsolete[key]}));
  const evidence = {key:retired[0],remote:old[0]};
  const conflictKey = 'settingsSyncConflict:'+retired[0];
  db.setSetting(conflictKey,evidence);
  const result = db.receiveSyncedSettings([...old,remote,{key:'unexpected'},{...remote,value:2}],'peer','self');
  assert.deepEqual(result,{applied:['readingPerDay'],rejected:2,skipped:0,conflicts:[]});
  assert.equal(db.getSetting('studySettings').readingPerDay,1);
  const keys = db.exportSyncedSettings('self').map(row=>row.key);
  assert.ok(keys.includes('readingPerDay'));
  for(const key of retired) {
    assert.ok(!SYNC_SETTING_KEYS.includes(key) && !keys.includes(key));
    assert.equal(db.query('SELECT 1 FROM settings_meta WHERE key=?').get(key),undefined);
  }
  assert.deepEqual(db.listSettingsConflicts(),[]);
  assert.deepEqual(db.getSetting(conflictKey),evidence);
});
test('D05 malformed folder data is inert, statistics still resolve paths and only real decks accept overrides',async t=>{
  let folder,deck;
  const db = upgraded(t, old=>{
    const parent = old.create({kind:'folder',title:'Parent'}).node.id;
    folder = old.create({kind:'folder',parentId:parent,title:'Child'}).node.id;
    deck = old.zones.createContainer('review','Deck');
    const put = old.query('INSERT INTO deck_settings(folder_id,overrides,updated_at) VALUES(?,?,?)');
    put.run(folder,'[]',now);
    put.run(parent,JSON.stringify({readingPerDay:0,newPerDay:0}),now);
    put.run(deck,JSON.stringify({...obsolete,desiredRetention:.88,readingPerDay:-1}),now);
  });
  const raw = ()=>db.query('SELECT * FROM deck_settings ORDER BY folder_id').all();
  const before=raw();
  const study=await StudyService.create(db,()=>now);
  assert.throws(()=>study.deckConfig(folder));
  await assert.rejects(study.saveDeckConfig({folderId:folder,overrides:{desiredRetention:.98}}));
  assert.equal(study.readingStatistics({folderId:folder}).title,'Parent / Child');
  assert.deepEqual(study.deckConfig(deck).overrides,{desiredRetention:.88});
  assert.deepEqual(raw(),before);
  await study.saveDeckConfig({folderId:deck,overrides:{...obsolete,readingPerDay:0,desiredRetention:.93}});
  assert.deepEqual(study.deckConfig(deck).overrides,{desiredRetention:.93});
  assert.equal(study.deckConfig(deck).effective.readingPerDay,null);
});
