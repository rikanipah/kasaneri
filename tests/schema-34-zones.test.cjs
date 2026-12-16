const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {Repository,StudyService}=require('../dist/storage-test.cjs');

function temporaryLibrary(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'kasaneri-schema-34-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}

function assertDefaultContainer(db,table,id,title){
  const row=db.query(`SELECT * FROM ${table} WHERE id=?`).get(id);
  assert.equal(row.title,title);
  assert.equal(row.parent_id,null);
  assert.equal(row.deleted_at,null);
  assert.equal(row.position,-999999);
  assert.ok(Number.isInteger(row.created_at)&&row.created_at>0);
  assert.equal(row.created_at,row.updated_at);
}

test('schema 34 initializes both default containers in a new library',t=>{
  const db=new Repository(temporaryLibrary(t));
  try{
    assert.equal(db.info().schemaVersion,47);
    assertDefaultContainer(db,'review_decks','review-deck:default','默认牌组');
    assertDefaultContainer(db,'system_folders','system-folder:default','默认文件夹');
    assert.equal(db.query('SELECT count(*) AS count FROM system_cards').get().count,0);
  }finally{db.close();}
});

test('schema 33 upgrade preserves directory and scheduling data and schema 34 can be replayed',async t=>{
  const dir=temporaryLibrary(t);
  let db=new Repository(dir);
  const reopen=()=>{
    db.close();
    db=null;
    db=new Repository(dir);
  };
  try{
    const folder=db.create({kind:'folder',title:'Legacy folder'}).node;
    const topic=db.create({kind:'topic',parentId:folder.id}).node;
    const material=db.create({kind:'material',parentId:topic.id}).node;
    const cloze=db.create({kind:'cloze',parentId:material.id}).node;
    const deleted=db.create({kind:'material',parentId:topic.id}).node;
    db.remove(deleted.id);
    const study=await StudyService.create(db);
    study.register(cloze.id);
    // Restore the schema 33 shape for the tables changed by this migration.
    db.db.exec(`
      DROP TABLE system_cards;
      DROP TABLE system_folders;
      DROP INDEX review_cards_deck;
      DROP INDEX IF EXISTS idx_review_cards_queue;
      DROP INDEX IF EXISTS idx_review_cards_due_cover;
      DROP INDEX IF EXISTS idx_review_cards_stage_stream;
      DROP TRIGGER IF EXISTS review_cards_denorm_insert;
      DROP TRIGGER IF EXISTS review_cards_denorm_deck;
      DROP TRIGGER IF EXISTS review_due_day_totals_insert;
      DROP TRIGGER IF EXISTS review_due_day_totals_delete;
      DROP TRIGGER IF EXISTS review_due_day_totals_update;
      DROP TRIGGER IF EXISTS review_cards_denorm_delete;
      ALTER TABLE review_cards DROP COLUMN review_deck_id;
      DROP TABLE review_decks;
      DROP TABLE deck_settings;
      CREATE TABLE deck_settings(folder_id TEXT PRIMARY KEY REFERENCES nodes(id),
        overrides TEXT NOT NULL CHECK(json_valid(overrides)),updated_at INTEGER NOT NULL);
      DROP TABLE memory_events;
      CREATE TABLE memory_events(event_id TEXT PRIMARY KEY,
        scope TEXT NOT NULL CHECK(scope IN ('relation','prerequisite')),
        a_id TEXT NOT NULL,b_id TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('on','off')),
        payload TEXT NOT NULL DEFAULT '{}',updated_at INTEGER NOT NULL,created_at INTEGER NOT NULL);
      CREATE INDEX memory_events_edge ON memory_events(scope,a_id,b_id,updated_at);
      PRAGMA user_version=33;
    `);
    assert.equal(db.info().schemaVersion,33);
    const legacySchedule=db.query('SELECT * FROM review_cards WHERE node_id=?').get(cloze.id);
    assert.ok(legacySchedule);
    const directory=()=>db.query('SELECT id,parent_id,folder_id,position,deleted_at FROM nodes ORDER BY id').all();
    const legacyDirectory=directory();
    db.query('INSERT INTO deck_settings VALUES(?,?,?)').run(folder.id,'{"newPerDay":3}',1);
    const addEvent=(id,scope)=>db.query(`INSERT INTO memory_events(event_id,scope,a_id,b_id,state,payload,updated_at,created_at)
      VALUES(?,?,?,?,'on',?,2,1)`).run(id,scope,topic.id,material.id,'{"order":1}');
    addEvent('legacy','relation');
    const legacySettings=db.query('SELECT * FROM deck_settings').all();
    const legacyEvents=db.query('SELECT * FROM memory_events').all();

    reopen();
    assert.equal(db.info().schemaVersion,47);
    assert.deepEqual(directory(),legacyDirectory);
    const {review_deck_id,...schedule}=db.query('SELECT * FROM review_cards WHERE node_id=?').get(cloze.id);
    assert.equal(review_deck_id,'review-deck:default');
    assert.deepEqual({...schedule},{...legacySchedule});
    assert.deepEqual(db.query('SELECT node_id,folder_id,position FROM system_cards').all().map(row=>({...row})),[
      {node_id:material.id,folder_id:'system-folder:default',position:material.position},
    ]);
    assert.deepEqual(db.query('SELECT * FROM deck_settings').all(),legacySettings);
    assert.deepEqual(db.query('SELECT * FROM memory_events').all(),legacyEvents);
    db.query('INSERT INTO deck_settings VALUES(?,?,?)').run('review-deck:default','{}',3);
    for(const scope of ['review_deck','review_deck_card','system_folder','system_card']) addEvent(scope,scope);
    assert.throws(()=>addEvent('invalid','unknown'),/CHECK constraint failed/);
    assert.throws(()=>db.query('INSERT INTO deck_settings VALUES(?,?,?)').run('invalid','not-json',3),/CHECK constraint failed/);
    assert.deepEqual(db.query('PRAGMA foreign_key_check').all(),[]);

    // An interrupted old-version replay must preserve later assignments and events.
    db.db.exec(`
      INSERT INTO review_decks VALUES('review-deck:custom','review-deck:default','Custom',0,1,1,NULL);
      INSERT INTO system_folders VALUES('system-folder:custom','system-folder:default','Custom',0,1,1,NULL);
      UPDATE review_cards SET review_deck_id='review-deck:custom';
      UPDATE system_cards SET folder_id='system-folder:custom',position=42;
      PRAGMA user_version=33;
    `);
    const scheduleBeforeReplay=db.query('SELECT * FROM review_cards ORDER BY node_id').all();
    const membershipsBeforeReplay=db.query('SELECT * FROM system_cards').all();
    const settingsBeforeReplay=db.query('SELECT * FROM deck_settings ORDER BY folder_id').all();
    const eventsBeforeReplay=db.query('SELECT * FROM memory_events ORDER BY event_id').all();
    reopen();
    assert.equal(db.info().schemaVersion,47);
    assert.deepEqual(db.query('SELECT * FROM review_cards ORDER BY node_id').all(),scheduleBeforeReplay);
    assert.deepEqual(db.query('SELECT * FROM system_cards').all(),membershipsBeforeReplay);
    assert.deepEqual(db.query('SELECT * FROM deck_settings ORDER BY folder_id').all(),settingsBeforeReplay);
    assert.deepEqual(db.query('SELECT * FROM memory_events ORDER BY event_id').all(),eventsBeforeReplay);
    assert.deepEqual(directory(),legacyDirectory);
  }finally{db?.close();}
});
