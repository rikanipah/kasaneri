// ===== 1.17：复习必须用「卡片所属牌组」的参数，而不是默认页参数 =====
// 语义（用户确认）：默认复习页只是兜底默认值；牌组单独设置后，该牌组下的卡片一律用牌组设置。
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,mkdirSync}=require('node:fs'),os=require('node:os');
const {join,resolve}=require('node:path');
const {Repository,StudyService,DEFAULT_SETTINGS}=require('../dist/storage-test.cjs');
// 单测断言的是精确到期时间，这里关掉学习步抖动
DEFAULT_SETTINGS.learningStepFuzz=false;DEFAULT_SETTINGS.reviewFuzz=false;

function repo(){return new Repository(mkdtempSync(join(os.tmpdir(),'deckparams-')));}

test('复习评分与卡片信息都按卡片所属牌组的参数计算',async()=>{
 const db=repo();try{
  const service=await StudyService.create(db,()=>Date.now());
  // 本用例验证的是「按牌组参数算天级间隔」，所以明确关掉短期学习步骤（1.133 起默认启用）
  const baseConfig=service.config();
  await service.saveConfig({settings:{...baseConfig.settings,enableShortTerm:false},shortcuts:baseConfig.shortcuts});
  const deckA=db.create({kind:'folder',title:'牌组A'}).node;
  const deckB=db.create({kind:'folder',title:'牌组B'}).node;
  const reviewA=db.zones.createContainer('review','复习牌组 A'),reviewB=db.zones.createContainer('review','复习牌组 B');
  // 牌组是在 StudyService 之后建的，先重建配置缓存（否则 configuration 找不到牌组）
  await service.hierarchyChanged();
  const make=(parent,title)=>{const node=db.create({parentId:parent.id,kind:'cloze',title}).node;
    db.save({id:node.id,revision:0,content:'问题',answer:'答案'});service.register(node.id);service.setEnabled(node.id,true);return node;};
  const cardA=make(deckA,'A卡'),cardB=make(deckB,'B卡');
  db.zones.moveCards('review',[cardA.id],reviewA);
  db.zones.moveCards('review',[cardB.id],reviewB);

  // 牌组A 单独设置：目标记忆率 0.8（明显区别于默认 0.9）
  await service.saveDeckConfig({folderId:reviewA,overrides:{desiredRetention:0.8}});

  // 卡片信息里的 settings 必须分别是各自牌组的解析结果
  const infoA=service.cardInfo({id:cardA.id}),infoB=service.cardInfo({id:cardB.id});
  assert.equal(infoA.settings.desiredRetention,0.8,'A 卡用牌组A设置');
  assert.equal(infoB.settings.desiredRetention,0.9,'B 卡用默认设置（未单独设置）');

  // 评分后 due 也必须按各自牌组的记忆率算：A 卡记忆率低 → 间隔更短
  const grade=(snapshot,rating)=>service.grade({sessionId:snapshot.sessionId,token:snapshot.item.token,revision:snapshot.item.revision,rating});
  let sessionA=service.startDeck(reviewA,'cards');
  assert.equal(sessionA.item.id,cardA.id);
  const previewA=sessionA.item.preview.find(p=>p.rating===3)?.dueAt;
  grade(sessionA,3);
  const dueA=Number(db.query('SELECT due_at FROM review_cards WHERE node_id=?').get(cardA.id).due_at);

  let sessionB=service.startDeck(reviewB,'cards');
  assert.equal(sessionB.item.id,cardB.id);
  const previewB=sessionB.item.preview.find(p=>p.rating===3)?.dueAt;
  grade(sessionB,3);
  const dueB=Number(db.query('SELECT due_at FROM review_cards WHERE node_id=?').get(cardB.id).due_at);

  assert.ok(previewA&&previewB,'两张卡都应有评分间隔预览');
  assert.notEqual(Number(previewA),Number(previewB),'不同记忆率的牌组间隔预览应不同');
  // 记忆率越低，允许的遗忘越多 → 间隔越长。A 用 0.8，B 用 0.9，所以 A 应更晚到期。
  assert.ok(dueA>dueB,'A 卡（80% 记忆率）间隔应长于 B 卡（90% 记忆率）：'+dueA+' vs '+dueB);
 }finally{db.close();}
});
