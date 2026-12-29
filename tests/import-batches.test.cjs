const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,rmSync}=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {Repository,StudyService,migrateNodePriorityV48,DEFAULT_SETTINGS,exportSelectedCardsToDirectory,mergeLibraryIntoRepository}=require('../dist/storage-test.cjs');

test('选卡导入分批隔离三区、来源目录参数和目标全局设置',async t=>{
 const root=mkdtempSync(join(tmpdir(),'kn-batches-'));
 const repos=[];
 t.after(()=>{
 for(const db of repos)if(db.db.isOpen)db.close();
 rmSync(root,{recursive:true,force:true,maxRetries:3});
 });
 function open(name,upgrade=false){
 const dir=join(root,name);
 if(upgrade){
 const first=new Repository(dir);
 repos.push(first);
 first.setSetting('seedLibraryV2',true);
 migrateNodePriorityV48(first);
 first.close();
 }
 const db=new Repository(dir);
 repos.push(db);
 return db;
 }
 const source=open('source',true), target=open('target',true);
 const folder=source.create({kind:'folder',title:'课程',parentId:source.ensureDefaultFolder()}).node.id;
 const add=(db,parentId,title)=>db.create({kind:'cloze',title,parentId,content:title,answer:'答案'}).node.id;
 const a=add(source,folder,'原题');
 add(source,folder,'不选');
 add(source,a,'子卡');
 add(target,target.ensureDefaultFolder(),'原题');
 const deck=source.zones.createContainer('review','课程牌组');
 const service=await StudyService.create(source);
 service.register(a,deck);
 source.query("INSERT OR REPLACE INTO system_cards(node_id,folder_id,position,updated_at) VALUES(?,?,1,?)").run(a,'system-folder:default',Date.now());
 source.setSetting('studySettings',{...DEFAULT_SETTINGS,desiredRetention:0.93,laterFolders:{[folder]:{threshold:5}}});
 target.setSetting('studySettings',{...DEFAULT_SETTINGS,desiredRetention:0.81});
 target.query('INSERT OR REPLACE INTO deck_settings VALUES(?,?,?)').run('review-deck:default',JSON.stringify({desiredRetention:0.88}),Date.now());
 const batchCards=[];
 for(let i=1;i<=3;i++){
 const stage=join(root,'stage'+i);
 source.setSetting('studySettings',{...source.getSetting('studySettings'),desiredRetention:0.90+i/100});
 exportSelectedCardsToDirectory(source,[a],stage);
 const report=mergeLibraryIntoRepository(target,stage,'来源',i!==3,true);
 assert.equal(report.cards,2);
 assert.equal(report.folderTitle,'导入('+i+')');
 const cardId=target.query(`SELECT n.id FROM nodes n JOIN nodes f ON f.id=n.folder_id
  JOIN nodes p ON p.id=f.parent_id WHERE p.parent_id=? AND n.kind<>'folder' AND n.title='原题'`).get(report.folderId)?.id;
 assert.ok(cardId);
 batchCards.push(cardId);
 }
 assert.equal(new Set(batchCards).size,batchCards.length);
 target.close();
 const db=open('target');
 const study=await StudyService.create(db);
 assert.equal(db.getSetting('studySettings').desiredRetention,0.81);
 assert.equal(db.query("SELECT count(*) n FROM nodes WHERE title='不选'").get().n,0);
 for(let i=1;i<=3;i++){
 const title='导入('+i+')';
 const get=(table,parent)=>db.query('SELECT id FROM '+table+' WHERE title=? AND parent_id=?').get(title,parent).id;
 const todo=get('nodes','folder:unfiled');
 const review=get('review_decks','review-deck:default');
 const system=get('system_folders','system-folder:default');
 assert.equal(study.deckConfig(review).effective.desiredRetention,0.81);
 const card=db.query('SELECT * FROM nodes WHERE id=?').get(batchCards[i-1]);
 assert.equal(card.title,'原题');
 assert.equal(db.query('SELECT p.parent_id id FROM nodes f JOIN nodes p ON p.id=f.parent_id WHERE f.id=?').get(card.folder_id).id,todo);
 const rule=db.getSetting('studySettings').laterFolders[card.folder_id];
 assert.equal(rule?.threshold,i===3?undefined:5);
 assert.equal(db.query('SELECT f.parent_id id FROM system_cards c JOIN system_folders f ON f.id=c.folder_id WHERE c.node_id=?').get(card.id).id,system);
 const mapped=db.query('SELECT review_deck_id id FROM review_cards WHERE node_id=?').get(card.id).id;
 assert.equal(study.deckConfig(mapped).effective.desiredRetention,i===3?0.81:0.90+i/100);
 }
});
