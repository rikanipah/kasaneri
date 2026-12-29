/** 学习、复习会话、待办推送与统计分析 IPC 动作契约。 */
import type {
  AgainChildCandidate,
  AgainChildSelection,
  CardInfoInput,
  DeckConfiguration,
  FolderCounts,
  OptimizeRequest,
  OptimizeResult,
  PriorityEvent,
  StudyChangeRecord,
  StudySnapshot,
} from './model';
import type { ReviewSettings, Shortcuts, StudySettings } from './settings';

export interface ReadingFolderCounts {
  folders: Record<string, FolderCounts>;
  readingDue: number;
}

export interface StudyEnrollmentPreview {
  total: number;
  direct: number;
  needChoice: number;
  choiceIds: string[];
}

export type ConfigPreview = {
  token: string;
  summary: ReturnType<typeof import('./reschedule-preview').summarizeReschedulePreview>;
};

export interface StudyActionContracts {
  configPreview: { input: StudyActionContracts['configSave']['input']; output: ConfigPreview | null };
  configConfirm: { input: { token: string }; output: StudyActionContracts['configSave']['output'] };
  configPreviewCancel: { input: { token: string }; output: boolean };
  deckConfigPreview: { input: StudyActionContracts['deckConfigSave']['input']; output: ConfigPreview | null };
  deckConfigConfirm: { input: { token: string }; output: StudyActionContracts['deckConfigSave']['output'] };
  systemFolderCounts: { input: undefined; output: Record<string, number> };
  folderCounts: {
    input: { readingFolderId: string | null } | undefined;
    output: Record<string, FolderCounts> | ReadingFolderCounts;
  };
  reviewDeckCounts: { input: undefined; output: Record<string, FolderCounts> };
  simulateWorkload: { input: unknown; output: unknown };
  minimumRetention: {
    input: { folderId?: string | null } | undefined;
    output: {
      version: 'FSRS-6' | 'FSRS-7';
      recommendedRetention: number | null;
      minWorkloadIndex: number | null;
      horizonDays: number;
      samples: number;
      source: 'default' | 'custom';
      reason?: string;
    };
  };
  reviewAgainDependents: {
    input: { sessionId: string; token: string; revision: number };
    output: AgainChildCandidate[];
  };
  recordForgotten: { input: { id: string }; output: unknown };
  resetMemory: { input: { id: string }; output: unknown };
  resetTodoMemory: { input: { id: string } | { ids: string[] }; output: unknown };
  clearMemoryHistory: { input: { id: string }; output: unknown };
  configGet: {
    input: undefined;
    output: { settings: StudySettings; shortcuts: Shortcuts };
  };
  configSave: {
    input: { settings: Partial<StudySettings>; shortcuts: Partial<Shortcuts> };
    output: { settings: StudySettings; shortcuts: Shortcuts };
  };
  nodeStudy: { input: { id: string }; output: unknown };
  previewStudyEnrollment: { input: { ids: string[] }; output: StudyEnrollmentPreview };
  setPriority: {
    input: { id: string; priority: number | null; reading?: boolean; priorityEvent?: PriorityEvent };
    output: unknown;
  };
  setStudyEnabled: {
    input: { id: string; enabled: boolean; memoryMode?: 'preserve' | 'new' };
    output: unknown;
  };
  setStudyEnabledBatch: {
    input: { ids: string[]; enabled: boolean; decisions?: Record<string, 'preserve' | 'new'> };
    output: unknown[];
  };
  restoreStudyEnabledBatch: { input: { changes: unknown[]; preserveBurial?: boolean }; output: unknown };
  enrollReadingCard: {
    input: {
      sessionId: string;
      token: string;
      revision: number;
      id: string;
      memoryMode?: 'preserve' | 'new';
    };
    output: { snapshot: StudySnapshot | null; change?: unknown };
  };
  undoReadingEnrollment: {
    input: { change: unknown; sessionId?: string; previousDeckId?: string };
    output: StudySnapshot | null;
  };
  buryCard: {
    input: { sessionId: string; token: string; revision: number };
    output: { change: StudyChangeRecord; study: StudySnapshot };
  };
  undoBuryCard: { input: { change: StudyChangeRecord; sessionId: string }; output: StudySnapshot | null };
  setRetentionBatch: { input: { ids: string[]; hold: boolean; undoGroup?: string }; output: string | undefined };
  setCardHold: { input: { id: string; hold: boolean; undoGroup?: string }; output: string | undefined };
  pauseCard: {
    input: { sessionId: string; token: string; revision: number };
    output: { change: StudyChangeRecord | null; study: StudySnapshot };
  };
  undoPauseCard: { input: { change: StudyChangeRecord | null; sessionId?: string }; output: StudySnapshot | null };
  reviewFocus: { input: { id: string; mode?: 'cards' | 'reading' }; output: StudySnapshot | null };
  reviewStart: {
    input: { folderId?: string | null; mode?: 'cards' | 'reading'; cardIds?: string[] } | undefined;
    output: StudySnapshot;
  };
  reviewStop: { input: { mode: 'cards' | 'reading' } | undefined; output: boolean };
  reviewRefresh: {
    input: { mode?: 'cards' | 'reading'; sessionId?: string } | undefined;
    output: StudySnapshot | null;
  };
  gradeTreeReading: {
    input: { id: string; action: 'read' | 'later' | 'dismiss'; position?: number };
    output: string;
  };
  reviewGrade: {
    input: {
      sessionId: string;
      token: string;
      revision: number;
      rating?: 1 | 2 | 3 | 4;
      action?: 'read' | 'later' | 'soon' | 'dismiss';
      position?: number;
      againChildren?: AgainChildSelection[];
    };
    output: StudySnapshot | null;
  };
  reviewUndo: { input: { sessionId?: string; eventId?: string }; output: StudySnapshot | null };
  readingUnqueue: { input: { id: string; sessionId: string }; output: unknown };
  deckConfig: { input: { folderId: string }; output: DeckConfiguration };
  deckConfigSave: {
    input: { folderId: string; overrides: Partial<ReviewSettings> | null };
    output: DeckConfiguration;
  };
  setTodoBuried: { input: { id: string; buried: boolean; undoEventId?: string }; output: { eventId: string } };
  setPushEnabled: { input: { id: string; enabled: boolean }; output: unknown };
  setReadingPosition: { input: { id: string; position: number }; output: unknown };
  cardInfo: { input: CardInfoInput; output: unknown };
  statistics: { input: { folderId?: string | null; range?: string; days?: number } | undefined; output: unknown };
  readingStatistics: {
    input: { folderId?: string | null; range?: string; days?: number } | undefined;
    output: unknown;
  };
  optimizeDeck: { input: OptimizeRequest; output: OptimizeResult | { cancelled: true } };
  optimizeBatchDraft: {
    input: import('./optimization-batch').OptimizationDraftInput;
    output: import('./optimization-batch').OptimizationDraftState | { cancelled: true };
  };
  optimizeBatch: {
    input: import('./optimization-batch').OptimizationBatchInput;
    output: import('./optimization-batch').OptimizationBatchState | { cancelled: true };
  };
  optimizeDeckApply: { input: { folderId: string | null }; output: OptimizeResult };
  retentionReport: {
    input: { folderId?: string | null; days?: number };
    output: {
      cards: number;
      days: number;
      historyCount: number;
      results: Array<{ retention: number; total: number; peak: number }>;
    };
  };
  optimizeDeckList: {
    input: undefined;
    output: Array<{ folderId: string | null; title: string; count: number }>;
  };
}
