// ===== 1.19：参数继承语义——卡片用「直接上一级」牌组的设置 =====
// 用户明确：卡片的记忆参数取它所在牌组（即卡片的上一级）；牌组之上还有更大的牌组时，
// 由最近的上一级掌控（哪个牌组自己有设置就用它，没有才继续往上继承），不是上上级跳过上一级。
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,mkdirSync}=require('node:fs'),os=require('node:os');
const {join,resolve}=require('node:path');
const {DEFAULT_SETTINGS,DeckProfiles,Repository,StudyService}=require('../dist/storage-test.cjs');

function repo(){return new Repository(mkdtempSync(join(os.tmpdir(),'inherit-')));}

test('卡片参数取直接上一级牌组；最近的有设置者胜出',async()=>{
 const db=repo();try{
  const service=await StudyService.create(db,()=>Date.now());
  // 层级：大纲（0.70）→ 中牌组（0.80）→ 小牌组（未设置）
  const top=db.create({kind:'folder',title:'大纲'}).node;
  const mid=db.create({kind:'folder',parentId:top.id,title:'中牌组'}).node;
  const leaf=db.create({kind:'folder',parentId:mid.id,title:'小牌组'}).node;
  const reviewTop=db.zones.createContainer('review','大纲');
  const reviewMid=db.zones.createContainer('review','中牌组',reviewTop);
  const reviewLeaf=db.zones.createContainer('review','小牌组',reviewMid);
  await service.hierarchyChanged();
  const make=(parent,title)=>{const node=db.create({parentId:parent.id,kind:'cloze',title}).node;
    db.save({id:node.id,revision:0,content:'问题',answer:'答案'});service.register(node.id);service.setEnabled(node.id,true);return node;};
  const inTop=make(top,'大纲里的卡'),inMid=make(mid,'中牌组里的卡'),inLeaf=make(leaf,'小牌组里的卡');

  for(const [card,deck] of [[inTop,reviewTop],[inMid,reviewMid],[inLeaf,reviewLeaf]])db.zones.moveCards('review',[card.id],deck);
  await service.saveDeckConfig({folderId:reviewTop,overrides:{desiredRetention:0.7}});
  await service.saveDeckConfig({folderId:reviewMid,overrides:{desiredRetention:0.8}});

  assert.equal(service.cardInfo({id:inTop.id}).settings.desiredRetention,0.7,'大纲里的卡用大纲设置');
  assert.equal(service.cardInfo({id:inMid.id}).settings.desiredRetention,0.8,'中牌组里的卡用中牌组设置（不是大纲的 0.7）');
  assert.equal(service.cardInfo({id:inLeaf.id}).settings.desiredRetention,0.8,'小牌组没单独设置 → 继承直接上一级（中牌组 0.8）');

  // 牌组视图也要能看出"继承自谁"：小牌组的 inheritedFrom 应是「中牌组」而不是「大纲」
  const leafConfig=service.deckConfig(reviewLeaf);
  assert.equal(leafConfig.effective.desiredRetention,0.8);
  assert.equal(leafConfig.inheritedFrom,'中牌组','小牌组继承链上最近的有设置者');
 }finally{db.close();}
});

test('牌组切换 FSRS 模型时使用对应权重，同模型后代继续继承',()=>{
 const db=repo();try{
  const parent=db.zones.createContainer('review','父牌组');
  const child=db.zones.createContainer('review','子牌组',parent);
  const grandchild=db.zones.createContainer('review','后代',child);
  const globalWeights=Array(21).fill(1);
  const childWeights=Array(34).fill(2);
  const settings={...DEFAULT_SETTINGS,fsrsVersion:'FSRS-6',fsrsWeights:globalWeights};
  const profiles=new DeckProfiles(db,settings,{folderId:child,overrides:{fsrsVersion:'FSRS-7'}});
  assert.deepEqual(profiles.resolve(parent).fsrsWeights,globalWeights);
  assert.deepEqual(profiles.resolve(child).fsrsWeights,[]);
  assert.deepEqual(profiles.resolve(grandchild).fsrsWeights,[]);
  const trained=new DeckProfiles(db,settings,{folderId:child,
    overrides:{fsrsVersion:'FSRS-7',fsrsWeights:childWeights}});
  assert.deepEqual(trained.resolve(grandchild).fsrsWeights,childWeights);
 }finally{db.close();}
});
