import type { NodeKind } from './model';

export interface TrashActionContracts {
  trashList: {
    input: { limit?: number } | undefined;
    output: Array<{
      id: string;
      title: string;
      kind: NodeKind;
      deletedAt: number;
      batchRootId?: string;
      batchStamp?: number;
    }>;
  };
  trashRestore: {
    input: { id: string; batchStamp?: number };
    output: { parentId: string | null; title: string } | null;
  };
  trashPurge: { input: { id: string }; output: boolean };
  trashCleanup: { input: { retentionDays?: number } | undefined; output: number };
}
