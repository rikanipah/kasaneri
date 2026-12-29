import type { Repository } from '../src/core/model';
import type { queryPreHoldRestoreState, setCardHoldRows } from '../src/study/store';
import type {
  listOptimizationDecks,
  optimizationGlobalSummary,
  optimizationFingerprint,
  optimizeParameters,
  retentionReport,
} from '../src/study/analytics';
import { algorithmOverdueDays, isVisibleByActualDue, relativeOverdueRate, type ThreeLayerInterval } from '../src/core/study-interval';
import type {StudyRequest} from '../src/study/contracts';

function verifyHoldEvidence(
  accept: (evidence: ReturnType<Repository['reading']['holdEvidence']>) => void,
  restore: (state: ReturnType<typeof queryPreHoldRestoreState>) => void,
  write: typeof setCardHoldRows,
  repo: Repository,
) {
  for (const status of ['review', 'todo', 'disabled', 'stop', 'invalid'] as const) {
    accept({ status, event: 'schedule' });
  }
  for (const status of ['completed', 'conflict', 'missing'] as const) {
    accept({ status });
    accept({ status, event: 'schedule' });
  }
  // @ts-expect-error 留存前处于复习队列必须有排程事件。
  accept({ status: 'review' });
  // @ts-expect-error 留存前处于待办队列必须有排程事件。
  accept({ status: 'todo' });
  // @ts-expect-error 两队列均关闭必须由显式事件证明。
  accept({ status: 'disabled' });
  // @ts-expect-error 旧停推需要可核验的原始事件。
  accept({ status: 'stop' });
  // @ts-expect-error 损坏记录仍可定位到原始事件。
  accept({ status: 'invalid' });
  // @ts-expect-error 暂停复习后转入待办，不是新的留存来源。
  accept({ status: 'paused', event: 'schedule' });
  // @ts-expect-error 旧完成记录允许缺省事件，不能填入 null。
  accept({ status: 'completed', event: null });
  restore({ reviewEnabled: true, pushEnabled: false });
  restore({ reviewEnabled: false, pushEnabled: true });
  restore({ reviewEnabled: false, pushEnabled: false });
  // @ts-expect-error 同一卡片不能同时恢复两个队列。
  restore({ reviewEnabled: true, pushEnabled: true });
  write(repo, 'card', 'hold');
  write(repo, 'card', { reviewEnabled: false, pushEnabled: true });
  // @ts-expect-error 不能省略恢复时的队列选择。
  write(repo, 'card', false);
}
void verifyHoldEvidence;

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

// 旧协议名 pauseCard 表示待办暂停，留存判断由 setCardHold 独立处理。
export async function verifyStudyBridge(
  bridge: import('../src/core/action-contracts').BridgeRequest,
  db: import('../src/app/database-client').DatabaseClient,
) {
  const current = { sessionId: 'session', token: 'item', revision: 1 };
  const paused = await bridge('pauseCard', current);
  await bridge('undoPauseCard', { change: paused.change, sessionId: paused.study.sessionId });
  const buried = await db.request('buryCard', current);
  await db.request('undoBuryCard', { change: buried.change, sessionId: buried.study.sessionId });
  await bridge('setCardHold', { id: 'card', hold: true });
  await db.request('openDiary');
  // @ts-expect-error 暂停复习使用会话身份，不能接收留存参数。
  bridge('pauseCard', { id: 'card', hold: true });
  // @ts-expect-error 暂停的实际回包使用 study。
  paused.snapshot;
  // @ts-expect-error 取消搁置必须提供原会话。
  bridge('undoBuryCard', { change: buried.change });
  // @ts-expect-error 不能以手写返回类型绕过留存判断。
  bridge<string>('setCardHold', current);
  // @ts-expect-error 旧停推字段不能充当留存开关。
  db.request('setRetentionBatch', { ids: ['card'], paused: true });
  // @ts-expect-error 日记日期和文件夹由工作线程确定。
  db.request('openDiary', { title: 'manual' });
}

export function verifyEditorWrites(
  editor: ConstructorParameters<typeof import('../src/ui/workspace/workspace-editor').WorkspaceEditor>[1],
) {
  const points = editor.drafts.request;
  void points('settingSet', { key: 'cardReadingPoints:card', value: [], revision: 1, before: null });
  void editor.view.writeSplit({ key: 'cardSplit:card', value: 60 });
  // @ts-expect-error 顶层没有可绕过各组权限的通用请求入口。
  void editor.request;
  // @ts-expect-error 编辑器不能设置日记目录。
  void editor.view.writeSplit({ key: 'diaryFolder', value: 60 });
  // @ts-expect-error 分栏设置不接受阅读点。
  void editor.view.writeSplit({ key: 'cardReadingPoints:card', value: 60 });
  // @ts-expect-error 分栏比例不能写字符串。
  void editor.view.writeSplit({ key: 'cardSplit:card', value: '60' });
  // @ts-expect-error 编辑器不能删除卡片。
  void points('remove', { id: 'card' });
  // @ts-expect-error 草稿写入不能设置日记目录。
  void points('settingSet', { key: 'diaryFolder', value: 60 });
  // @ts-expect-error 视图不得拿到草稿提交入口。
  void editor.view.request;
  // @ts-expect-error 选区操作不直接写入数据库。
  void editor.selection.request;
  // @ts-expect-error 导航回调不得更新分栏。
  void editor.navigation.writeSplit;
  // @ts-expect-error 阅读点写入只接受自己的键，不管理分栏比例。
  void points('settingSet', { key: 'cardSplit:card', value: 60 });
  // @ts-expect-error 阅读点变更必须附带修订号和基线。
  void points('settingSet', { key: 'cardReadingPoints:card', value: [] });
}

export function checkReportPermissions(context: import('../src/study/analytics').StatsContext) {
  const repository = context.store.repository;
  repository.query('SELECT 1').get();
  void repository.db.isTransaction;
  // @ts-expect-error 统计没有可执行任意 SQL 的数据库句柄。
  repository.db.exec('DELETE FROM review_cards');
  // @ts-expect-error 即使通过 get 取回结果也不能提交写语句。
  repository.query('UPDATE review_cards SET enabled=0 RETURNING node_id').get();
  // @ts-expect-error 只读语句不提供 run。
  repository.query('SELECT 1').run();
  // @ts-expect-error 维护索引属于外层服务。
  repository.flushFtsDirty();
  // @ts-expect-error 报表不负责保存或修改节点。
  repository.save({});
  // @ts-expect-error 报表没有清空缓存的能力。
  context.cacheHub.invalidate();
  // @ts-expect-error 报表不能写入队列计数。
  void context.cacheHub.counts;
}

export function checkQueuePermissions(
  quota: import('../src/study/queue').QuotaContext,
  queue: import('../src/study/queue').QueueContext,
) {
  quota.repository.query('SELECT r.review_deck_id AS folder_id,0').all();
  const candidates = queue.repository.query('SELECT r.node_id AS id,r.stage FROM review_cards r ORDER BY due_at,id');
  candidates.iterate();
  // @ts-expect-error 候选流不得整批载入。
  candidates.all();
  // @ts-expect-error 不能读取无关的设置表。
  quota.repository.query('SELECT * FROM settings').all();
  // @ts-expect-error 队列不能更改牌组树。
  queue.profiles.folders.clear();
  // @ts-expect-error 每日配额不能修改用户设置。
  quota.settings.dayStartHour = 1;
  // @ts-expect-error 排队不能修改牌组配置。
  queue.profiles.resolve(null).maximumInterval = 1;
  // @ts-expect-error 配额读取不能修改设置。
  void quota.repository.setSetting;
  // @ts-expect-error 队列不能取得任意 SQL 执行句柄。
  void queue.repository.db;
  // @ts-expect-error 候选查询不允许更新卡片，即使要取回变更行。
  queue.repository.query('UPDATE review_cards SET enabled=0 RETURNING node_id').get();
  // @ts-expect-error 查询结果不可作为写语句执行。
  quota.repository.query('SELECT r.review_deck_id AS folder_id,0').run();
  // @ts-expect-error 队列不继承整个仓库的设置写权限。
  void queue.repository.setSetting;
  // @ts-expect-error 配额不需要流式读取候选。
  quota.repository.query('SELECT r.review_deck_id AS folder_id,0').iterate();
}

export function checkReadingPermissions(
  schedule: Parameters<typeof import('../src/reading/push').pushSchedule>[0],
  priority: Parameters<typeof import('../src/reading/push').pushPriority>[0],
  due: Parameters<typeof import('../src/reading/actual-due').actualTodoDue>[0],
  planChange: Parameters<typeof import('../src/reading/schedule').planTodoPriorityChange>[0],
  change: Parameters<typeof import('../src/reading/schedule').changeTodoPriority>[0],
  action: Parameters<typeof import('../src/reading/actions').applyReadingAction>[0],
) {
  void priority.repository.getNode;
  void due.repository.reading.readingLoads;
  void schedule.repository.reading.lastTodoEvent;
  void planChange.repository.reading.lastTodoEvent;
  void change.repository.reading.retimeTodo;
  void action.repository.reading.insertReadingLog;
  // @ts-expect-error 只读规划优先度换档不得写入设置。
  void planChange.repository.setSetting;
  // @ts-expect-error 只读规划优先度换档不得直接改期。
  void planChange.repository.reading.retimeTodo;
  // @ts-expect-error 继承优先级无需读取历史或改期。
  void priority.repository.reading;
  // @ts-expect-error 计算排期不能写入调整值。
  void schedule.repository.setSetting;
  // @ts-expect-error 计算排期不能直接改期。
  void schedule.repository.reading.retimeTodo;
  // @ts-expect-error 计算排期无权追加同步操作。
  void schedule.sync;
  // @ts-expect-error 选择实际落日不能提交阅读进度。
  void due.repository.reading.applyReadingProgress;
  // @ts-expect-error 改优先级不能伪造阅读记录。
  void change.repository.reading.insertReadingLog;
  // @ts-expect-error 提交评价不能调用改优先级专用的改期接口。
  void action.repository.reading.retimeTodo;
}

export function verifyZoneWrites(
  bridge: import('../src/core/action-contracts').BridgeRequest,
  db: import('../src/app/database-client').DatabaseClient,
  snapshot: import('../src/core/model').ZoneContainerRemoval,
) {
  const target = { zone: 'review' as const, cardIds: ['card'], containerId: 'deck' };
  const moved: Promise<undefined> = bridge('zoneMoveCards', { ...target, peerId: 'peer', after: true });
  const restored: Promise<undefined> = db.request('zoneRestoreContainer', { zone: 'system', snapshot });
  // @ts-expect-error 移卡使用 cardIds，不能用旧的 ids 和 position。
  db.request('zoneMoveCards', { zone: 'system', ids: ['card'], containerId: 'folder', position: 1 });
  // @ts-expect-error 位置开关必须是布尔值。
  bridge('zoneMoveCards', { ...target, after: 1 });
  // @ts-expect-error 移卡没有数量返回值，不能指定泛型绕过。
  bridge<number>('zoneMoveCards', target);
  // @ts-expect-error 恢复容器必须传入撤销快照。
  bridge('zoneRestoreContainer', { zone: 'review' });
  // @ts-expect-error 恢复没有布尔结果，不能指定泛型绕过。
  db.request<'zoneRestoreContainer', boolean>('zoneRestoreContainer', { zone: 'review', snapshot });
  return { moved, restored };
}

type WorkerRoutes = typeof import('../src/worker/handlers').WORKER_ACTION_HANDLERS;
type ActionContext<A extends keyof WorkerRoutes> = Parameters<WorkerRoutes[A]>[0];

export function checkActionAccess(
  get: ActionContext<'get'>,
  open: ActionContext<'openCard'>,
  diary: ActionContext<'openDiary'>,
  graph: ActionContext<'graphData'>,
  settings: ActionContext<'settingGet'>,
  stats: ActionContext<'statistics'>,
  relation: ActionContext<'memoryTree'>,
  read: ActionContext<'syncContentRead'>,
  points: ActionContext<'syncPointIssues'>,
  zone: ActionContext<'zoneChildren'>,
  close: ActionContext<'close'>,
  move: ActionContext<'move'>,
) {
  void get.repository.getNode;
  void open.repository.getNodeForEditor;
  void diary.repository.nodes.diaryChild;
  void read.ops.contentJournal().readVersions;
  void close.ops.close;
  void move.ops.writeDirectoryMove;
  // @ts-expect-error 移动目录只通过专属入口写入。
  void move.repository;
  // @ts-expect-error 动作表不能退化为开放字符串索引。
  type UnknownAction = ActionContext<'notAnAction'>;
  // @ts-expect-error 查卡没有保存入口。
  void get.repository.save;
  // @ts-expect-error 打开卡片不能改排程。
  void open.study.grade;
  // @ts-expect-error 日记不能删除节点。
  void diary.repository.remove;
  // @ts-expect-error 图谱只接收查询。
  graph.repository.query('UPDATE nodes SET title=title');
  // @ts-expect-error 图谱查询结果不能执行写入。
  graph.repository.query('SELECT 1').run();
  // @ts-expect-error 读取设置不能更改设置。
  void settings.repository.setSetting;
  // @ts-expect-error 报表处理器无评分提交权。
  void stats.study.grade;
  // @ts-expect-error 查树不能删除关系。
  void relation.relations.remove;
  // @ts-expect-error 读取版本不能代替用户选版。
  void read.ops.contentJournal().choose;
  // @ts-expect-error 查阅冲突不能写点位。
  void points.repository.setSetting;
  // @ts-expect-error 读取分区目录不能移动卡片。
  void zone.repository.zones.moveCards;
  // @ts-expect-error 关闭动作不能打开业务服务。
  void close.repository;
}

export function checkGradeAndConflictAccess(
  preview: import('../src/study/deck-scheduler').GradePreviewContext,
  commit: import('../src/study/deck-scheduler').GradeContext,
  conflict: import('../src/sync/content-sync/content-journal-conflicts').StructureConflictContext,
  transfer: import('../src/app/library-host/transfer-ipc').TransferIpcContext,
) {
  void preview.pool.getSettings;
  void commit.store.writeFsrsGradeResult;
  void conflict.repository.sync.listLocalChildrenRefs;
  void transfer.windows.getMainWindow()?.webContents.reloadIgnoringCache;
  // @ts-expect-error 评分预览不能提交评分。
  void preview.store;
  // @ts-expect-error 预览不调整负载。
  void preview.pool.adjustLoadBalance;
  // @ts-expect-error 评分提交不能直接操作底层库。
  void commit.store.repository;
  // @ts-expect-error 结构冲突只读取节点元数据。
  void conflict.repository.getNode('a')?.content;
  // @ts-expect-error 结构预览不得更改节点。
  void conflict.repository.save;
  // @ts-expect-error 传输入口不能关闭主窗口。
  void transfer.windows.getMainWindow()?.close;
  // @ts-expect-error 传输入口不能自行广播任意主题。
  transfer.windows.broadcastMain('other', null, null);
}

export function checkSyncAccess(
  events: ActionContext<'syncOps'>,
  max: ActionContext<'syncOpsStreamMax'>,
  stream: ActionContext<'syncOpsStream'>,
  cursor: ActionContext<'syncOpCursor'>,
  index: ActionContext<'syncOpIndex'>,
  conflicts: ActionContext<'syncConflictRecords'>,
  archive: ActionContext<'syncArchiveConflict'>,
) {
  // @ts-expect-error 导出不能执行删除。
  events.repository.query('DELETE FROM review_log');
  // @ts-expect-error 导出只能读取结果行。
  events.repository.query('SELECT 1').run();
  // @ts-expect-error 读取上界不写游标。
  void max.repository.sync.writeSyncOpCursor;
  // @ts-expect-error 分页不能追加事件。
  void stream.repository.sync.appendSyncOp;
  // @ts-expect-error 游标管理不能修改索引。
  void cursor.repository.setSetting;
  // @ts-expect-error 初始化索引无权替换卡片。
  void index.repository.save;
  // @ts-expect-error 冲突列表不负责归档。
  void conflicts.repository.setSetting;
  // @ts-expect-error 归档不更改事件流。
  void archive.repository.sync;
}

// 任一新动作如取得整个主库或学习服务，编译即失败。
type FullServiceActions = {
  [A in keyof WorkerRoutes]: ActionContext<A> extends
    | { repository: import('../src/data/database').Repository }
    | { study: import('../src/study/study').StudyService }
    ? A
    : never;
}[keyof WorkerRoutes];

export function checkWorkerAssembly(
  runtime: import('../src/worker/handlers').WorkerRuntimeContext,
  transfer: ActionContext<'importAnkiExport'>,
  stage: ActionContext<'exportCardsStage'>,
  save: ActionContext<'saveImageOcclusion'>,
  undo: ActionContext<'undoImageOcclusion'>,
  queue: import('../src/study/queue').QueueContext,
) {
  const noFullServices: [FullServiceActions] extends [never] ? true : false = true;
  void transfer.ops.importAnkiExport;
  void stage.ops.previewExportRemoval;
  void save.ops.saveImageOcclusion;
  void undo.ops.validateOcclusionUndo;
  // @ts-expect-error Worker 装配层只通过专用关闭操作管理生命周期。
  void runtime.repository.close;
  // @ts-expect-error 学习服务内部会话未暴露给派发器。
  void runtime.study.sessions;
  // @ts-expect-error 训练列表所需只读入口不能取得完整资料库。
  void runtime.study.repository.remove;
  // @ts-expect-error 传输动作没有主库句柄。
  void transfer.repository;
  // @ts-expect-error 预导出不含移除原卡的权限。
  void stage.ops.removeExportedNodes;
  // @ts-expect-error 图片遮挡保存不能打开撤销入口。
  void save.ops.undoImageOcclusion;
  // @ts-expect-error 图片遮挡撤销不能直接读取主库。
  void undo.repository;
  // @ts-expect-error 不能替换共享时钟。
  queue.now = () => 0;
  // @ts-expect-error 无权替换牌组解析器。
  queue.profiles.resolve = queue.profiles.resolve;
  const model = queue.deckScheduler('sample').model;
  // @ts-expect-error 队列不能修改调度器实现。
  model.forgettingCurve = model.forgettingCurve;
  return noFullServices;
}

// @ts-expect-error 不能通过任一嵌套服务取得数据库连接。
export type DatabaseEscape = import('../src/worker/context').WorkerAccess<{ repository: 'db' }>;
// @ts-expect-error 不能通过学习服务取得完整主库。
export type StudyEscape = import('../src/worker/context').WorkerAccess<{ study: 'repository' }>;

export function checkSyncConflictReaders(
  obsolete: ActionContext<'syncConflictObsolete'>,
  decisions: ActionContext<'syncConflictResolutions'>,
  pending: ActionContext<'syncClearRatings'>,
  remember: ActionContext<'syncRememberConflict'>,
  archive: ActionContext<'syncArchiveConflict'>,
  records: ActionContext<'syncConflictRecords'>,
  choices: ActionContext<'syncDecisions'>,
) {
  obsolete.repository.sync.getReviewState('card');
  decisions.repository.getSetting('syncResolution:sample');
  pending.repository.transaction(() => pending.repository.getNode('card'));
  records.repository.sync.listSettingsByGlob('syncConflictRecord:*', true);
  choices.repository.sync.listSettingsByGlob('syncDecision:*');
  // @ts-expect-error 过期判断不能获得数据库句柄。
  void obsolete.repository.db;
  // @ts-expect-error 批量查询不能修改排程。
  void decisions.repository.sync.updateReviewSchedule;
  // @ts-expect-error 读裁决不得查看设备私有配置。
  decisions.repository.getSetting('diaryFolder');
  // @ts-expect-error 清除评价列表的事务不开放写能力。
  pending.repository.transaction(() => pending.repository.setSetting('studySettings', {}));
  // @ts-expect-error 清除评价列表不能取得底层数据库。
  void pending.repository.db;
  // @ts-expect-error 旧冲突凭证查询不开放写入手柄。
  obsolete.repository.query('SELECT 1 FROM node_tags WHERE node_id=? AND tag=?').run();
  // @ts-expect-error 队列证据不能替换为任意 SELECT。
  obsolete.repository.query('SELECT * FROM settings');
  // @ts-expect-error 记录冲突不允许清除学习历史。
  remember.repository.query('DELETE FROM review_log');
  // @ts-expect-error 归档只能写入原冲突键。
  archive.repository.setSetting('studySettings', {});
  // @ts-expect-error 记录列表不允许扫描所有设置。
  records.repository.sync.listSettingsByGlob('*', true);
  // @ts-expect-error 裁决列表不能读取冲突历史。
  choices.repository.sync.listSettingsByGlob('syncConflictRecord:*');
}

// 即使未取得整个 Repository，暴露原始连接或任意写 SQL 也应失败。
type UnrestrictedSyncWrites = {
  [A in Extract<keyof WorkerRoutes, `sync${string}`>]: ActionContext<A> extends
    | { repository: { db: import('node:sqlite').DatabaseSync } }
    | { repository: { query: (sql: string) => Pick<import('node:sqlite').StatementSync, 'run'> } }
    ? A
    : never;
}[Extract<keyof WorkerRoutes, `sync${string}`>];

export function checkSyncWriteOperations(
  apply: ActionContext<'syncApplyOps'>,
  replay: ActionContext<'syncReplayPending'>,
  exchange: ActionContext<'syncHistoryExchange'>,
  choose: ActionContext<'syncChooseRatings'>,
  resolve: ActionContext<'syncResolveConflict'>,
  decisions: ActionContext<'syncApplyDecisions'>,
  gc: ActionContext<'syncContentGc'>,
  config: ActionContext<'syncSaveSettings'>,
  pending: Parameters<typeof import('../src/sync/op-reducers').pendingDecisionOps>[0],
) {
  const safe: [UnrestrictedSyncWrites] extends [never] ? true : false = true;
  void apply.ops.applyIncomingOps;
  void replay.ops.replayPending;
  void exchange.ops.exchangeHistory;
  void choose.ops.chooseRatings;
  void resolve.ops.resolveConflict;
  void decisions.ops.applyDecisions;
  pending.sync.listSettingsByGlob('syncPendingOp:schedule:*');
  config.repository.setSetting('syncDeviceName', 'device');
  // @ts-expect-error 回放不接受调用方提供的事件。
  replay.ops.replayPending([]);
  // @ts-expect-error 写入入口不能跳过补偿过程直接操作数据库。
  void apply.repository;
  // @ts-expect-error 交换历史凭据不能直接裁决。
  void exchange.ops.chooseRatings;
  // @ts-expect-error 评价选择不能替换重算器。
  choose.ops.chooseRatings({cardId:'a',token:'t',choice:'keep'}, () => {});
  // @ts-expect-error 单个冲突处理不得批量应用。
  void resolve.ops.applyDecisions;
  // @ts-expect-error 批量裁决不得代用户选择冲突。
  void decisions.ops.resolveConflict;
  // @ts-expect-error 关系回收事务不允许删除学习记录。
  gc.repository.transaction(() => gc.repository.query('DELETE FROM review_log'));
  // @ts-expect-error 退休凭据只允许写入。
  gc.repository.query('INSERT OR IGNORE INTO retired_memory_events(event_id) VALUES(?)').all();
  // @ts-expect-error 同步配置不得覆盖牌组配置。
  config.repository.setSetting('studySettings', {});
  // @ts-expect-error 设备名称不得写到口令键。
  config.repository.setSetting('syncSecret', 'device');
  // @ts-expect-error 等待裁决的事件筛选不得读取全部配置。
  pending.sync.listSettingsByGlob('*');
  return safe;
}
