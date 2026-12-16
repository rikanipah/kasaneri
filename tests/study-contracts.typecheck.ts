import type { Repository } from '../src/core/model';
import type {
  listOptimizationDecks,
  optimizationGlobalSummary,
  optimizationFingerprint,
  optimizeParameters,
  retentionReport,
} from '../src/study/analytics';
import { algorithmOverdueDays, isVisibleByActualDue, relativeOverdueRate, type ThreeLayerInterval } from '../src/core/study-interval';
import type {StudyRequest} from '../src/study/contracts';

async function verify(request:StudyRequest){
 const change=await request('setStudyEnabled',{id:'card',enabled:true,memoryMode:'new'});
 if(change)await request('restoreStudyEnabledBatch',{changes:[change],preserveBurial:true});
 await request('reviewGrade',{sessionId:'session',token:'token',revision:1,rating:3});
 await request('reviewGrade',{sessionId:'session',token:'token',revision:1,action:'read',position:10});
 const batch=await request('setStudyEnabledBatch',{ids:['card'],enabled:false});
 await request('restoreStudyEnabledBatch',{changes:batch});
 const reset=await request('resetMemory',{id:'card'});
 await request('restoreStudyEnabledBatch',{changes:[reset]});
 await request('setPushEnabled',{id:'card',enabled:true});
 await request('nodeStudy',{id:'card'});
 await request('clearMemoryHistory',{id:'card'});
 // @ts-expect-error 批量入队使用卡片编号数组。
 await request('setStudyEnabledBatch',{ids:'card',enabled:true});
 // @ts-expect-error 不接受以数值表示待办开关。
 await request('setPushEnabled',{id:'card',enabled:0});
 // @ts-expect-error 对于删除历史，必须提供卡片编号。
 await request('clearMemoryHistory',{});
 const started=await request('reviewStart',{mode:'cards',folderId:'deck'});
 const scoped=await request('reviewRefresh',{sessionId:started.sessionId});
 const reading=await request('reviewRefresh',{mode:'reading'});
 // 会话可能已经被另一端的操作结束（牌组被删），刷新结果为 null 时没有可用的模式。
 if(reading)await request('reviewFocus',{id:'card',mode:reading.mode});
 await request('reviewUndo',{sessionId:started.sessionId});
 await request('reviewStop',{mode:'cards'});
 if(scoped?.item){
  const submission={sessionId:scoped.sessionId,token:scoped.item.token,revision:scoped.item.revision};
  const buried=await request('buryCard',submission);
  await request('undoBuryCard',{change:buried.change,sessionId:scoped.sessionId});
  await request('reviewAgainDependents',submission);
  const enrollment=await request('enrollReadingCard',{...submission,id:scoped.item.id,memoryMode:'preserve'});
  if(enrollment.change)await request('undoReadingEnrollment',{change:enrollment.change,sessionId:scoped.sessionId});
  // @ts-expect-error 待办入队必须绑定当前会话及卡片版本。
  await request('enrollReadingCard',{id:scoped.item.id,memoryMode:'new'});
 }
 await request('reviewStop');
 // @ts-expect-error 不接受任意会话模式。
 await request('reviewStart',{mode:'all'});
 // @ts-expect-error 只允许用会话编号请求有范围的刷新。
 await request('reviewRefresh',{sessionId:1});
 const config=await request('configGet');
 await request('configSave',{settings:{...config.settings,prerequisiteReviewDays:4},shortcuts:config.shortcuts});
 const deck=await request('deckConfigSave',{folderId:'deck',overrides:{prerequisiteReadingDays:7}});
 await request('deckConfig',{folderId:deck.folderId});
 await request('setPrerequisite',{id:'card',prerequisiteId:'other',mode:'require',expected:null});
 await request('setPriority',{id:'card',priority:null});
 await request('setCardHold',{id:'card',hold:false});
 // @ts-expect-error 先修更新需要比较之前的值。
 await request('setPrerequisite',{id:'card',prerequisiteId:'other',mode:'require'});
 // @ts-expect-error 牌组门槛是数值。
 await request('deckConfigSave',{folderId:'deck',overrides:{prerequisiteReviewDays:'7'}});
 // @ts-expect-error 留存开关必须是布尔值。
 await request('setCardHold',{id:'card',hold:'false'});
 const paused=await request('pauseCard',{sessionId:'session',token:'token',revision:1});
 await request('undoPauseCard',{change:paused.change});
 const snapshot=await request('reviewRefresh');
 // @ts-expect-error 返回值不是任意对象。
 snapshot.nonexistent;
 // @ts-expect-error 入队方式只能是保留或新卡。
 await request('setStudyEnabled',{id:'card',enabled:true,memoryMode:'reset'});
 // @ts-expect-error enabled 必须是布尔值。
 await request('setStudyEnabled',{id:'card',enabled:1});
 // @ts-expect-error 缺少评分提交版本。
 await request('reviewGrade',{sessionId:'session',token:'token',rating:3});
 // @ts-expect-error 评分超出范围。
 await request('reviewGrade',{sessionId:'session',token:'token',revision:1,rating:5});
 // @ts-expect-error 不接受拼错的待办操作。
 await request('reviewGrade',{sessionId:'session',token:'token',revision:1,action:'laterx'});
 // @ts-expect-error 不允许伪造缺少前后排程的撤销载荷。
 await request('restoreStudyEnabledBatch',{changes:[{id:'card'}]});
 // @ts-expect-error 暂停必须提交会话和版本。
 await request('pauseCard',{id:'card'});
 // @ts-expect-error 未收录动作不能经此入口调用。
 await request('unknownAction',{});
}
void verify;

function verifyIntervalInputs(interval: ThreeLayerInterval) {
  const actual = { actual: { actualDueAt: interval.actual.actualDueAt } };
  const due = { algorithm: { algorithmDueAt: interval.algorithm.algorithmDueAt } };
  const rate = { algorithm: { ...due.algorithm, algorithmDays: interval.algorithm.algorithmDays } };
  isVisibleByActualDue(0, actual);
  algorithmOverdueDays(0, due, 4);
  relativeOverdueRate(0, rate, 4);
  isVisibleByActualDue(0, interval);
  algorithmOverdueDays(0, interval, 4);
  relativeOverdueRate(0, interval, 4);
  // @ts-expect-error 算法到期日不能决定是否出卡。
  isVisibleByActualDue(0, rate);
  // @ts-expect-error 逾期天数不能根据实际到期日计算。
  algorithmOverdueDays(0, actual, 4);
  // @ts-expect-error 相对逾期率不能使用实际间隔层。
  relativeOverdueRate(0, actual, 4);
  // @ts-expect-error 只有算法到期日，缺少算法间隔天数。
  relativeOverdueRate(0, due, 4);
  // @ts-expect-error 实际天数不能充当相对逾期率的分母。
  relativeOverdueRate(0, { algorithm: { ...due.algorithm, actualDays: 10 } }, 4);
}
void verifyIntervalInputs;

// 直接从业务入口提取参数，防止入口改回完整资料库后反例仍能通过。
function verifyAnalysisReaders(
  repository: Repository,
  decks: Parameters<typeof listOptimizationDecks>[0],
  summary: Parameters<typeof optimizationGlobalSummary>[0],
  fingerprint: Parameters<typeof optimizationFingerprint>[0],
  training: Parameters<typeof optimizeParameters>[0],
  report: Parameters<typeof retentionReport>[0],
) {
  const inputs: [typeof decks, typeof summary, typeof fingerprint, typeof training, typeof report] =
    [repository, repository, repository, repository, repository];
  decks.reviewDecks().map(deck => deck.id);
  decks.query('PRAGMA table_info(review_decks)').all();
  summary.query('SELECT count(*) AS count FROM review_log').all();
  const sample = 'SELECT l.node_id,l.reviewed_at,l.rating,l.before_state,l.details FROM review_log l ORDER BY l.reviewed_at DESC,l.event_id DESC LIMIT ?';
  training.query(sample).iterate(10);
  fingerprint.query(sample).iterate(10);
  report.query('SELECT l.reviewed_at AS at,l.rating AS rating,l.details FROM review_log l').all();
  // @ts-expect-error 牌组枚举不可执行可写配置指令。
  decks.query('PRAGMA user_version=1');
  // @ts-expect-error 递归统计不能开放任意带有公共表表达式的写入。
  decks.query('WITH ids AS (SELECT 1) DELETE FROM review_log');
  // @ts-expect-error 汇总语句不暴露写入方法。
  summary.query('SELECT count(*) AS count FROM review_log').run();
  // @ts-expect-error 训练不能直接写入学习设置。
  training.setSetting('studySettings', {});
  // @ts-expect-error 训练不能批量物化全部样本。
  training.query(sample).all();
  // @ts-expect-error 计算指纹不得获得原始数据库句柄。
  fingerprint.db;
  // @ts-expect-error 留存报告不可删除学习历史。
  report.query('DELETE FROM review_log');
  // @ts-expect-error 留存报告不需要读取牌组树。
  report.reviewDecks();
  return inputs;
}
void verifyAnalysisReaders;
