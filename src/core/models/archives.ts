/** 库内存档管理与逐项对比接口。 */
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
  ): Promise<{
    counts: Record<string, number>;
    rows: { group: string; key: string; now: string; then: string }[];
    total: number;
  }>;
}
