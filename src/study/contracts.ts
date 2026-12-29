/** 高风险复习动作的请求与返回契约，直接关联服务签名。 */
import type { ReviewSettings, Shortcuts, StudySettings } from '../core/settings';
import type { optimizeParameters } from './analytics';
import type { StudyService } from './study';

type EnableArgs = Parameters<StudyService['setEnabled']>;
type EnableBatchArgs = Parameters<StudyService['setEnabledBatch']>;
type PushArgs = Parameters<StudyService['setPushEnabled']>;
type RestoreArgs = Parameters<StudyService['restoreEnabledBatch']>;
type UndoBuryArgs = Parameters<StudyService['undoBury']>;
type PriorityArgs = Parameters<StudyService['setPriority']>;
type HoldArgs = Parameters<StudyService['setHold']>;
type SessionMode = NonNullable<Parameters<StudyService['stop']>[0]>;
export interface StudyActions {
  configGet: { input: undefined; output: ReturnType<StudyService['config']> };
  configSave: {
    input: { settings: Partial<StudySettings>; shortcuts: Partial<Shortcuts> };
    output: Awaited<ReturnType<StudyService['saveConfig']>>;
  };
  deckConfig: {
    input: { folderId: Parameters<StudyService['deckConfig']>[0] };
    output: ReturnType<StudyService['deckConfig']>;
  };
  deckConfigSave: {
    input: {
      folderId: Parameters<StudyService['saveDeckConfig']>[0]['folderId'];
      overrides: Partial<ReviewSettings> | null;
    };
    output: Awaited<ReturnType<StudyService['saveDeckConfig']>>;
  };
  optimizeDeckApply: {
    input: { folderId: string | null };
    output: Awaited<ReturnType<typeof optimizeParameters>>;
  };
  setPrerequisite: {
    input: Parameters<StudyService['setPrerequisite']>[0];
    output: ReturnType<StudyService['setPrerequisite']>;
  };
  setPriority: {
    input: {
      id: PriorityArgs[0];
      priority: PriorityArgs[1];
      reading?: PriorityArgs[2];
      priorityEvent?: PriorityArgs[3];
    };
    output: ReturnType<StudyService['setPriority']>;
  };
  setRetentionBatch: { input: { ids: string[]; hold: boolean; undoGroup?: string }; output: string | undefined };
  setCardHold: { input: { id: HoldArgs[0]; hold: HoldArgs[1]; undoGroup?: string }; output: string | undefined };
  reviewStart: {
    input: {
      folderId?: Parameters<StudyService['startDeck']>[0] | null;
      mode?: Parameters<StudyService['startDeck']>[1];
      cardIds?: string[];
    };
    output: ReturnType<StudyService['startDeck']>;
  };
  reviewStop: { input: { mode: SessionMode } | undefined; output: ReturnType<StudyService['stop']> };
  reviewFocus: {
    input: { id: Parameters<StudyService['focus']>[0]; mode?: SessionMode };
    output: ReturnType<StudyService['focus']>;
  };
  buryCard: { input: Parameters<StudyService['buryActive']>[0]; output: ReturnType<StudyService['buryActive']> };
  undoBuryCard: {
    input: { change: UndoBuryArgs[0]; sessionId: UndoBuryArgs[1] };
    output: ReturnType<StudyService['undoBury']>;
  };
  reviewAgainDependents: {
    input: Parameters<StudyService['againDependents']>[0];
    output: ReturnType<StudyService['againDependents']>;
  };
  recordForgotten: {
    input: { id: Parameters<StudyService['recordForgotten']>[0] };
    output: ReturnType<StudyService['recordForgotten']>;
  };
  readingUnqueue: {
    input: { id: string; sessionId: string };
    output: ReturnType<StudyService['unqueue']>;
  };
  reviewGrade: { input: Parameters<StudyService['grade']>[0]; output: ReturnType<StudyService['grade']> };
  gradeTreeReading: {
    input: Parameters<StudyService['gradeTreeReading']>[0];
    output: ReturnType<StudyService['gradeTreeReading']>;
  };
  reviewRefresh: { input: { mode: SessionMode } | undefined; output: ReturnType<StudyService['refresh']> };
  reviewUndo: {
    input: { eventId: string; sessionId?: string } | { sessionId: string };
    output: ReturnType<StudyService['undo']>;
  };
  pauseCard: { input: Parameters<StudyService['pauseActive']>[0]; output: ReturnType<StudyService['pauseActive']> };
  undoPauseCard: {
    input: { change: Parameters<StudyService['undoPause']>[0]; sessionId?: string };
    output: ReturnType<StudyService['undoPause']>;
  };
  enrollReadingCard: {
    input: Parameters<StudyService['enrollReading']>[0];
    output: ReturnType<StudyService['enrollReading']>;
  };
  undoReadingEnrollment: {
    input: {
      change: Parameters<StudyService['undoReadingEnrollment']>[0];
      sessionId?: string;
      previousDeckId?: string;
    };
    output: ReturnType<StudyService['undoReadingEnrollment']>;
  };
  setStudyEnabled: {
    input: { id: EnableArgs[0]; enabled: EnableArgs[1]; memoryMode?: EnableArgs[2] };
    output: ReturnType<StudyService['setEnabled']>;
  };
  previewStudyEnrollment: {
    input: { ids: string[] };
    output: ReturnType<StudyService['previewEnrollment']>;
  };
  setStudyEnabledBatch: {
    input: { ids: EnableBatchArgs[0]; enabled: EnableBatchArgs[1]; decisions?: EnableBatchArgs[2] };
    output: ReturnType<StudyService['setEnabledBatch']>;
  };
  setTodoBuried: { input: { id: string; buried: boolean; undoEventId?: string }; output: { eventId: string } };
  setPushEnabled: {
    input: { id: PushArgs[0]; enabled: PushArgs[1] };
    output: ReturnType<StudyService['setPushEnabled']>;
  };
  nodeStudy: { input: { id: Parameters<StudyService['nodeState']>[0] }; output: ReturnType<StudyService['nodeState']> };

  addCardTag: { input: { id: string; tag: string }; output: number };
  removeCardTag: { input: { id: string; tag: string }; output: true };
  resetMemory: {
    input: { id: Parameters<StudyService['resetMemory']>[0] };
    output: ReturnType<StudyService['resetMemory']>;
  };
  resetTodoMemory: {
    input: { id: string } | { ids: string[] };
    output: ReturnType<StudyService['resetTodo']> | ReturnType<StudyService['resetTodoBatch']>;
  };
  clearMemoryHistory: {
    input: { id: Parameters<StudyService['clearMemoryHistory']>[0] };
    output: ReturnType<StudyService['clearMemoryHistory']>;
  };
  restoreStudyEnabledBatch: {
    input: { changes: RestoreArgs[0]; preserveBurial?: RestoreArgs[1] };
    output: ReturnType<StudyService['restoreEnabledBatch']>;
  };
}
export interface StudyRequest {
  (action: 'resetTodoMemory', payload: { id: string }): Promise<ReturnType<StudyService['resetTodo']>>;
  (action: 'resetTodoMemory', payload: { ids: string[] }): Promise<ReturnType<StudyService['resetTodoBatch']>>;
  (
    action: 'reviewRefresh',
    payload: { sessionId: Parameters<StudyService['refreshIfActive']>[0] },
  ): Promise<ReturnType<StudyService['refreshIfActive']>>;
  <K extends keyof StudyActions>(
    action: K,
    ...args: undefined extends StudyActions[K]['input']
      ? [payload?: StudyActions[K]['input']]
      : [payload: StudyActions[K]['input']]
  ): Promise<StudyActions[K]['output']>;
}
