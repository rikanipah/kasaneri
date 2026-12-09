const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {
  Repository,StudyService,
  buildContainerTargets,filterContainerTargets,pushRecentTarget,
}=require('../dist/storage-test.cjs');

test('zone-triage builds container paths, filters by path and tracks 3 recent targets',()=>{
  const containers=[
    {id:'review-deck:default',parentId:null,title:'默认牌组',kind:'folder',position:-999999},
    {id:'review-deck:a',parentId:null,title:'英语',kind:'folder',position:1},
    {id:'review-deck:a1',parentId:'review-deck:a',title:'词根',kind:'folder',position:1},
    {id:'review-deck:b',parentId:null,title:'数学',kind:'folder',position:2},
  ];
  const targets=buildContainerTargets(containers,'review-deck:default');
  assert.deepEqual(targets.map(item=>[item.id,item.path]),[
    ['review-deck:a','英语'],
    ['review-deck:a1','英语 / 词根'],
    ['review-deck:b','数学'],
  ]);
  assert.deepEqual(filterContainerTargets(targets,'英语 /').map(item=>item.id),['review-deck:a1']);
  assert.deepEqual(filterContainerTargets(targets,'数学').map(item=>item.id),['review-deck:b']);
  let recent=[];
  for(const id of ['d1','d2','d3','d4','d2'])recent=pushRecentTarget(recent,id);
  assert.deepEqual(recent,['d2','d4','d3']);
});

test('zone-triage moves only direct container cards and leaves todo hierarchy untouched',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'kasaneri-zone-triage-'));
  const db=new Repository(join(dir,'library'));
  try{
    const todoFolder=db.create({kind:'folder',title:'待办父目录'}).node;
    const topic=db.create({kind:'topic',parentId:todoFolder.id,title:'原主题卡'}).node;
    const cloze=[1,2,3].map(n=>db.create({kind:'cloze',parentId:topic.id,title:`检测${n}`,content:`题${n}`,answer:`答${n}`}).node);
    const subCloze=db.create({kind:'cloze',parentId:topic.id,title:'子牌组检测卡',content:'题',answer:'答'}).node;
    const extracts=[1,2,3].map(n=>db.create({kind:'material',parentId:topic.id,title:`提取${n}`,content:`文${n}`}).node);

    await StudyService.create(db);
    const deckA=db.zones.createContainer('review','牌组 A');
    const subDeck=db.zones.createContainer('review','默认子牌组','review-deck:default');
    db.zones.moveCards('review',[subCloze.id],subDeck);

    // 默认牌组直属卡片不含子牌组中的卡片
    const directReview=db.zones.children('review','review-deck:default').items.filter(item=>item.kind!=='folder');
    assert.deepEqual(directReview.map(item=>item.id),cloze.map(item=>item.id));

    // 第 1 张移入牌组 A，第 2 张保留，第 3 张新建牌组 B 并移入
    db.zones.moveCards('review',[cloze[0].id],deckA);
    const deckB=db.zones.createContainer('review','牌组 B');
    db.zones.moveCards('review',[cloze[2].id],deckB);

    assert.equal(db.zones.path('review',cloze[0].id).at(-1).parentId,deckA);
    assert.equal(db.zones.path('review',cloze[1].id).at(-1).parentId,'review-deck:default');
    assert.equal(db.zones.path('review',cloze[2].id).at(-1).parentId,deckB);
    for(const card of cloze){
      const stored=db.getNode(card.id);
      assert.equal(stored.parentId,topic.id);
      assert.equal(stored.folderId,todoFolder.id);
    }

    // 体系区默认文件夹同理
    const folderA=db.zones.createContainer('system','体系 A');
    const directSystem=db.zones.children('system','system-folder:default').items.filter(item=>item.kind!=='folder');
    assert.deepEqual(directSystem.map(item=>item.id),extracts.map(item=>item.id));
    db.zones.moveCards('system',[extracts[0].id],folderA);
    const folderB=db.zones.createContainer('system','体系 B');
    db.zones.moveCards('system',[extracts[2].id],folderB);

    assert.equal(db.zones.path('system',extracts[0].id).at(-1).parentId,folderA);
    assert.equal(db.zones.path('system',extracts[1].id).at(-1).parentId,'system-folder:default');
    assert.equal(db.zones.path('system',extracts[2].id).at(-1).parentId,folderB);
    for(const card of extracts){
      const stored=db.getNode(card.id);
      assert.equal(stored.parentId,topic.id);
      assert.equal(stored.folderId,todoFolder.id);
    }
  }finally{
    db.close();
    rmSync(dir,{recursive:true,force:true});
  }
});


test('zoneRemoveContainer snapshot restores deleted branch, card memberships and deck settings',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'kasaneri-zone-restore-'));
  const db=new Repository(join(dir,'library'));
  try{
    const folder=db.create({kind:'folder',title:'原目录'}).node;
    const card=db.create({kind:'cloze',parentId:folder.id,title:'恢复牌组测试卡',content:'题',answer:'答'}).node;
    const study=await StudyService.create(db);
    const parent=db.zones.createContainer('review','父牌组');
    const child=db.zones.createContainer('review','子牌组',parent);
    db.zones.moveCards('review',[card.id],child);
    await study.hierarchyChanged();
    await study.saveDeckConfig({folderId:child,overrides:{desiredRetention:0.85}});

    const snapshot=db.zones.removeContainer('review',parent);
    assert.equal(db.zones.path('review',card.id).at(-1).parentId,'review-deck:default');
    assert.equal(db.query('SELECT overrides FROM deck_settings WHERE folder_id=?').get(child),undefined);

    db.zones.restoreContainer('review',snapshot);
    await study.hierarchyChanged();
    assert.equal(db.zones.path('review',card.id).at(-1).parentId,child);
    assert.equal(study.deckConfig(child).overrides?.desiredRetention,0.85);
  }finally{
    db.close();
    rmSync(dir,{recursive:true,force:true});
  }
});
