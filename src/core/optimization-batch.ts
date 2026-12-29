/** 一键层级优化请求和窗口可见进度，训练依据保留在数据库线程。 */
export interface TrainingControl {
  id: string;
  flag: Int32Array;
}

export interface OptimizationBatchInput {
  action: 'status' | 'start' | 'resume' | 'step' | 'discard';
  token?: string;
}

export type OptimizationDraftInput =
  | OptimizationBatchInput
  | { action: 'preview' | 'confirm' | 'restart'; token: string };
export type OptimizationDraftState = Omit<OptimizationBatchState, 'results' | 'phase'> & {
  summary?: import('./action-contracts-study').ConfigPreview['summary'];
  completed?: number;
  phase: 'idle' | 'running' | 'ready' | 'preview' | 'saving' | 'done';
  results: Array<
    Omit<OptimizationBatchState['results'][number], 'status'> & { status: 'staged' | 'skipped' | 'failed' | 'applied' }
  >;
};

export interface OptimizationBatchState {
  token: string;
  enabled: boolean;
  phase: 'idle' | 'running' | 'done';
  total: number;
  results: Array<{
    folderId: string | null;
    title: string;
    status: 'applied' | 'skipped' | 'failed';
    reason: string;
  }>;
  nextTitle: string;
  saved?: 'configSave' | 'deckConfigSave';
}
