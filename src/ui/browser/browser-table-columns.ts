/** 复习浏览表格的列定义、标签映射与交互回调契约。 */
import { getLocale, t } from '../../core/i18n';
import type { CatalogQuery, CatalogRow } from '../../core/model';

export const columns = [
  { key: 'title', label: '标题', sort: 'title', direction: 'asc', width: 260 },
  { key: 'kind', label: '类型', sort: 'kind', direction: 'desc', width: 70 },
  { key: 'folder', label: '文件夹', sort: 'folder', direction: 'asc', width: 130 },
  { key: 'state', label: '状态', sort: 'state', direction: 'desc', width: 116 },
  { key: 'due', label: '到期', sort: 'due', direction: 'asc', width: 150 },
  { key: 'reps', label: '次数', sort: 'reps', direction: 'desc', width: 60 },
  { key: 'createdAt', label: '添加日期', sort: 'created', direction: 'desc', width: 102 },
  { key: 'updatedAt', label: '修改日期', sort: 'updated', direction: 'desc', width: 102 },
] as const;
export type Column = (typeof columns)[number];
export type ColumnKey = Column['key'];
export type Sort = NonNullable<CatalogQuery['sort']>;
export type Direction = NonNullable<CatalogQuery['direction']>;
export const byKey = new Map<string, Column>(columns.map(column => [column.key, column]));
export const kinds = { folder: '文件夹', topic: '主题', material: '提取', cloze: '检测卡' };
export const states = {
  new: '新卡',
  learning: '学习中',
  review: '复习',
  blocked: '先修父卡锁定',
  hold: '留存判断',
  buried: '已搁置',
  suspended: '待办暂停',
  push: '待办中',
  unscheduled: '未排程',
  completed: '已完成',
  leech: 'leech',
};
export function browserRowClass(card?: Pick<CatalogRow, 'kind' | 'state' | 'hold'>): string {
  if (!card || card.kind === 'folder') return '';
  if (card.hold || card.state === 'hold') return 'is-hold';
  if (card.state === 'suspended') return 'is-paused';
  return '';
}
export function browserStateLabel(card?: Pick<CatalogRow, 'kind' | 'state' | 'hold'>): string {
  if (!card || card.kind === 'folder') return '';
  if (card.hold || card.state === 'hold' || card.state === 'suspended') return '';
  return card.state ? t(states[card.state]) : '';
}
export const rowHeight = 30;
export const maxTableScrollPx = 16_000_000;

export interface Actions {
  select(ids: string[], active: string | null): void;
  open(row: CatalogRow): void;
  context(row: CatalogRow, event: MouseEvent): void;
  sort(): void;
  hasConflict(id: string): boolean;
}

export function formatCellValue(row: CatalogRow, key: ColumnKey): string {
  const editable = !row.deletedAt && row.kind !== 'folder';
  switch (key) {
    case 'title':
      return row.title;
    case 'kind':
      return t(kinds[row.kind]);
    case 'folder':
      return row.folderTitle || '—';
    case 'state':
      return t(states[row.state]);
    case 'due':
      return editable && row.dueAt
        ? new Date(row.dueAt).toLocaleString(getLocale(), { dateStyle: 'short', timeStyle: 'short' })
        : '—';
    case 'reps':
      return editable ? String(row.reps) : '—';
    case 'createdAt':
      return row.createdAt ? new Date(row.createdAt).toLocaleDateString(getLocale()) : '—';
    case 'updatedAt':
      return row.updatedAt ? new Date(row.updatedAt).toLocaleDateString(getLocale()) : '—';
  }
}
