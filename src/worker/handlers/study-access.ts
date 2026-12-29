/** 复习和分区动作逐项声明读写能力；训练与报告使用原有受限查询接口。 */
import type { OptimizationBatchInput, OptimizationDraftInput } from '../../core/optimization-batch';
import type { optimizationScope } from '../../study/optimization-batch';
import type { optimizeParameters, retentionReport } from '../../study/analytics';
import type { WorkerRuntimeOps, WorkerAccess, WorkerActionHandler, WorkerHandlers } from '../context';

type TrainingAccess = { readonly repository: Parameters<typeof optimizeParameters>[0] };
type ProfileRead = 'config' | 'deckConfig';

type BatchRunner = WorkerRuntimeOps['runOptimizationBatch'];
type BatchAction<Draft extends boolean> = WorkerActionHandler<{
  readonly ops: {
    readonly runOptimizationBatch: (
      input: Draft extends true ? OptimizationDraftInput : OptimizationBatchInput,
      draft: Draft,
      control?: import('../../core/optimization-batch').TrainingControl,
    ) => ReturnType<BatchRunner>;
  };
}>;

export type StudyHandlers = WorkerHandlers<{
  zoneContainers: { zones: 'listContainers' };
  zoneChildren: { zones: 'children' };
  zoneCreateContainer: { zones: 'createContainer'; study: 'hierarchyChanged' };
  zoneRenameContainer: { zones: 'renameContainer'; study: 'hierarchyChanged' };
  zoneMoveContainer: { zones: 'moveContainer'; study: 'hierarchyChanged' };
  zoneRemoveContainer: { zones: 'removeContainer'; study: 'hierarchyChanged' };
  zoneRestoreContainer: { zones: 'restoreContainer'; study: 'hierarchyChanged' };
  zoneMoveCards: { zones: 'moveCards'; study: 'invalidateReviewQueue' };
  zoneBranches: { zones: 'branches' };
  zonePath: { zones: 'path' };
  systemFolderCounts: { zones: 'systemFolderCounts' };
  configGet: { study: 'config' };
  configSave: { study: 'saveConfig' | 'config'; directory: 'invalidate' };
  configPreview: { study: 'previewConfig' };
  configConfirm: { study: 'confirmConfig' | 'config'; directory: 'invalidate' };
  configPreviewCancel: { study: 'cancelConfigPreview' };
  deckConfigPreview: { study: 'previewDeckConfig' };
  deckConfigConfirm: { study: 'confirmDeckConfig' };
  deckConfig: { study: 'deckConfig' };
  deckConfigSave: { study: 'saveDeckConfig' };
  nodeStudy: { study: 'nodeState' };
  setPriority: { study: 'setPriority' };
  setStudyEnabled: { study: 'previewEnrollment' | 'setEnabled' };
  previewStudyEnrollment: { study: 'previewEnrollment' };
  buryCard: { study: 'buryActive' };
  undoBuryCard: { study: 'undoBury' };
  setRetentionBatch: { directory: 'invalidate'; study: 'setHoldBatch' };
  setCardHold: { directory: 'invalidate'; study: 'setHold' };
  setStudyEnabledBatch: { study: 'setEnabledBatch' };
  restoreStudyEnabledBatch: { study: 'restoreEnabledBatch' };
  changeKind: { directory: 'invalidate'; study: 'changeKind'; points: 'save' };
  undoChangeKind: { directory: 'invalidate'; study: 'undoChangeKind'; points: 'undo' };
  cardInfo: { study: 'cardInfo' };
  statistics: { catalogData: 'blockedJson'; study: 'config' | 'statistics' };
  simulateWorkload: { study: 'simulateWorkload' };
  minimumRetention: { study: 'minimumRetention' };
  reviewStart: { study: 'start' | 'startDeck' };
  reviewStop: { study: 'stop' };
  reviewRefresh: { study: 'refresh' | 'refreshIfActive' };
  reviewFocus: { study: 'focus' };
  pauseCard: { study: 'pauseActive' };
  undoPauseCard: { study: 'undoPause' };
  gradeTreeReading: { study: 'gradeTreeReading'; directory: 'invalidate' };
  reviewGrade: { study: 'grade'; directory: 'invalidate' };
  reviewAgainDependents: { study: 'againDependents' };
  recordForgotten: { study: 'recordForgotten' };
  resetMemory: { study: 'resetMemory' };
  resetTodoMemory: { study: 'resetTodo' | 'resetTodoBatch' };
  clearMemoryHistory: { study: 'clearMemoryHistory' };
  reviewUndo: { study: 'undo'; directory: 'invalidate' };
}> & {
  optimizeBatch: BatchAction<false>;
  optimizeBatchDraft: BatchAction<true>;
  optimizeDeck: WorkerActionHandler<TrainingAccess & WorkerAccess<{ study: ProfileRead }>>;
  optimizeDeckApply: WorkerActionHandler<
    TrainingAccess & WorkerAccess<{ study: ProfileRead | 'saveConfig' | 'saveDeckConfig' }>
  >;
  optimizeDeckList: WorkerActionHandler<{ readonly study: Parameters<typeof optimizationScope>[0] }>;
  retentionReport: WorkerActionHandler<
    { readonly repository: Parameters<typeof retentionReport>[0] } & WorkerAccess<{ study: 'config' }>
  >;
};
