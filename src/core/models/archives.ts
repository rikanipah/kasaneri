/** 库内存档管理与逐项对比接口。 */
export interface ArchiveEvent {
  action: string;
  at: number | null;
  undone: number | null;
  dueBefore?: string | number;
  dueAfter?: string | number;
}
export interface ArchiveDifference {
  group: string;
  key: string;
  change: 'add' | 'remove' | 'modify';
  now: string;
  then: string;
  relation?: string;
  fields?: { field: string; now: string; then: string }[];
  currentName: string;
  priorName: string;
  currentEvent?: ArchiveEvent;
  priorEvent?: ArchiveEvent;
}
export interface ArchiveBridge {
  forceSync(): Promise<boolean>;
  archives(
    action: 'manual' | 'list' | 'delete',
    id?: string,
  ): Promise<
    { id: string; reason: 'manual' | 'daily' | 'restore' | 'upgrade' | 'force'; at: number; parent: string | null }[]
  >;
  compareArchive(
    id: string,
    offset: number,
    group?: string,
  ): Promise<{
    counts: Record<string, number>;
    rows: ArchiveDifference[];
    total: number;
  }>;
}

type FileSelection = { id: string; nodeId: string; revision: number };
type FileText = { content: string; answer: string };
export interface FileSnapshotContracts {
  fileSnapshotList: {
    input: { limit?: number } | undefined;
    output: Array<FileSelection & { title: string; preview: string; createdAt: number }>;
  };
  fileSnapshotCompare: { input: FileSelection; output: { current: FileText; selected: FileText; same: boolean } };
  fileSnapshotRestore: { input: FileSelection; output: { changed: boolean } };
}
