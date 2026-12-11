/** 编辑器选区拖入记忆树行时建立高亮锚点与撤销记录。 */
import type { Anchor, MemoryBranch } from '../../core/model';
import type { Draft } from '../primitives';
import type { UndoEntry } from '../primitives';

export interface SelectionDragEvent {
  section: 'question' | 'answer';
  from: number;
  to: number;
  x: number;
  y: number;
  phase: 'move' | 'drop' | 'end';
}

export interface SelectionDragDeps {
  onlyRelated: () => boolean;
  services: {
    request: <T = unknown>(action: string, payload?: unknown) => Promise<T>;
    enqueue: (action: () => Promise<void>) => Promise<void>;
    save: () => Promise<void>;
    recordUndo: (entry: UndoEntry) => void;
  };
  currentDraft: () => Draft | null;
  relations: {
    previewDrop: (point: { x: number; y: number } | null, onlyRelated: boolean) => boolean;
    dropAt: (
      x: number,
      y: number,
      onlyRelated: boolean,
    ) => { targetId: string; branch: MemoryBranch; role: 'parent' | 'sibling' | 'child' } | null;
  };
  refresh: {
    afterLink: (branch: 'memory') => Promise<void>;
    anchors: () => Promise<void>;
  };
}

export function createSelectionDragHandler(deps: SelectionDragDeps): (event: SelectionDragEvent) => boolean {
  const { services, relations, refresh } = deps;
  return event => {
    const onlyRelated = deps.onlyRelated();
    if (event.phase === 'end') {
      relations.previewDrop(null, onlyRelated);
      return false;
    }
    if (event.phase === 'move') return relations.previewDrop({ x: event.x, y: event.y }, onlyRelated);
    const hit = relations.dropAt(event.x, event.y, onlyRelated);
    if (!hit) return false;
    void services.enqueue(async () => {
      const draft = deps.currentDraft();
      if (!draft || event.from >= event.to) return;
      await services.save();
      if (deps.currentDraft() !== draft) return;
      const sourceId = draft.note.id,
        revision = draft.note.revision;
      const { targetId, role } = hit;
      const existing = (
        await services.request<Array<{ id: string; anchor: Anchor }>>('anchors', { id: sourceId })
      ).find(
        item =>
          item.id === targetId &&
          (item.anchor.section ?? 'question') === event.section &&
          item.anchor.highlight === 'related',
      )?.anchor;
      await services.request('setDirectedHighlight', {
        sourceId,
        targetId,
        from: event.from,
        to: event.to,
        section: event.section,
        revision,
        relation: role,
      });
      services.recordUndo({
        run: async applied => {
          await services.save();
          if (existing) {
            const start = existing.start ?? 0;
            await services.request('setDirectedHighlight', {
              sourceId,
              targetId,
              from: start,
              to: start + existing.quote.length,
              section: existing.section ?? 'question',
              revision: deps.currentDraft()?.note.id === sourceId ? deps.currentDraft()!.note.revision : revision,
            });
          } else {
            await services.request('removeHighlight', {
              id: targetId,
              sourceId,
            });
          }
          applied();
          await refresh.afterLink('memory');
        },
      });
      await refresh.afterLink('memory');
    });
    return true;
  };
}
