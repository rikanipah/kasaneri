/** 卡片学习状态投影与标签快捷操作（hold/buried/leech）。 */
import { t } from '../../core/i18n';
import type { Material } from '../../core/model';
import { queryNodeStateRows, setNodeTagFlag } from '../store';

type NodeReader<K extends keyof Material> = {
  readonly getNode: (id: string) => Readonly<Pick<Material, K>> | null;
};

export function buildNodeState(
  repository: NodeReader<'kind' | 'priority'> & Parameters<typeof queryNodeStateRows>[0],
  now: number,
  priority: (id: string) => number,
  id: string,
) {
  const node = repository.getNode(id);
  if (!node || node.kind === 'folder') return null;
  const { review, push, hold, lastReadAction } = queryNodeStateRows(repository, id);
  const active = node.kind === 'cloze' && !!review?.enabled;
  const buriedReview = Number(review?.buried_until || 0) > now;
  const buriedTodo = Number(push?.buried_until || 0) > now;
  const buried = buriedReview || buriedTodo;
  const dismissed = !active && !push?.enabled && lastReadAction === 'dismiss';
  const reviewed = Boolean(review && Number(review.stage || 0) > 0);
  return {
    enabled: node.kind === 'cloze' ? !!review?.enabled : !!push?.enabled,
    reviewEnabled: active,
    pushEnabled: !!push?.enabled,
    buried: !!buried,
    buriedReview,
    buriedTodo,
    hold,
    dismissed,
    reviewed,
    priority: node.priority,
    effectivePriority: priority(id),
    kind: active ? 'fsrs' : 'reading',
    dueAt: (active ? review : push)?.due_at || null,
    readingPosition: Number(push?.reading_position || 0),
  };
}

export function runSetCardTag(
  repository: NodeReader<'kind'> & Parameters<typeof setNodeTagFlag>[0],
  callbacks: {
    setHold: (id: string, on: boolean) => void;
    bury: (id: string) => void;
    unbury: (id: string) => void;
    invalidate: () => void;
  },
  id: string,
  tag: string,
  on: boolean,
): void {
  const node = repository.getNode(id);
  if (!node || node.kind === 'folder') throw Error(t('卡片不存在。'));
  const value = tag.trim();
  if (!value || /\s/u.test(value)) throw Error(t('标签不能带空格。'));
  if (value === 'hold') {
    callbacks.setHold(id, on);
    return;
  }
  if (value === 'buried') {
    if (on) callbacks.bury(id);
    else callbacks.unbury(id);
    return;
  }
  if (value === 'leech') {
    setNodeTagFlag(repository, id, 'leech', on);
    callbacks.invalidate();
    return;
  }
  setNodeTagFlag(repository, id, value, on);
  callbacks.invalidate();
}
