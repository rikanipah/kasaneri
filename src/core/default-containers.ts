/** 三区固定默认容器与附属默认文件夹（日记、恢复）的身份判定。 */
import { t } from './i18n';

export type DefaultContainerZone = 'todo' | 'review' | 'system';

export interface DefaultContainerFlags {
  todo: boolean;
  review: boolean;
  system: boolean;
}

export const ATTACHED_DEFAULT_FOLDER_TITLES = ['日记', '恢复'] as const;

export function defaultContainersEnabled(_stored?: unknown): DefaultContainerFlags {
  return { todo: true, review: true, system: true };
}

export function isAttachedDefaultFolderTitle(title: string): boolean {
  return (ATTACHED_DEFAULT_FOLDER_TITLES as readonly string[]).includes(title);
}

export function isProtectedTodoFolder(node: {
  id: string;
  kind: string;
  parentId: string | null;
  title: string;
}): boolean {
  if (node.kind !== 'folder') return false;
  return (
    node.id === 'folder:unfiled' || (node.parentId === 'folder:unfiled' && isAttachedDefaultFolderTitle(node.title))
  );
}

export function defaultContainerDisabledError(zone: DefaultContainerZone): Error {
  if (zone === 'review') {
    return Error(t('复习区已取消设立「默认牌组」。请先新建或选择一个目标复习牌组，或前往设置重新开启默认牌组。'));
  }
  if (zone === 'system') {
    return Error(t('体系区已取消设立「默认文件夹」。请先新建或选择一个目标体系文件夹，或前往设置重新开启默认文件夹。'));
  }
  return Error(t('待办区已取消设立「默认文件夹」。请先新建或选择一个目标待办文件夹，或前往设置重新开启默认文件夹。'));
}

export function defaultContainerNonEmptyError(zone: DefaultContainerZone, count: number): Error {
  if (zone === 'review') {
    return Error(t('复习「默认牌组」内仍有 {0} 项内容，请先移至其他牌组后再取消设立。', count));
  }
  if (zone === 'system') {
    return Error(t('体系「默认文件夹」内仍有 {0} 项内容，请先移至其他体系文件夹后再取消设立。', count));
  }
  return Error(t('待办「默认文件夹」内仍有 {0} 项内容，请先移至其他文件夹后再取消设立。', count));
}
