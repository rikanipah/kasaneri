/** 回收站列表、单项与清空批次恢复的 IPC 契约。 */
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
