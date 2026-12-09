/** 编辑器选区拖入记忆树行时建立高亮锚点与撤销记录。 */
import type { Anchor, Material, MemoryBranch } from '../core/model';
import type { Draft } from './draft';
import type { UndoEntry } from './undo-stack';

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
  request: <T = any>(action: string, payload?: unknown) => Promise<T>;
  enqueue: (action: () => Promise<void>) => Promise<void>;
  save: () => Promise<void>;
  currentDraft: () => Draft | null;
  previewDrop: (point: { x: number; y: number } | null, onlyRelated: boolean) => boolean;
  dropAt: (
    x: number,
    y: number,
    onlyRelated: boolean,
  ) => { targetId: string; branch: MemoryBranch; role: 'parent' | 'sibling' | 'child' } | null;
  recordUndo: (entry: UndoEntry) => void;
  refreshAfterLink: (branch: 'memory') => Promise<void>;
  refreshAnchors: () => Promise<void>;
}

export function createSelectionDragHandler(deps: SelectionDragDeps): (event: SelectionDragEvent) => boolean {
  return event => {
    const onlyRelated = deps.onlyRelated();
    if (event.phase === 'end') {
      deps.previewDrop(null, onlyRelated);
      return false;
    }
    if (event.phase === 'move') return deps.previewDrop({ x: event.x, y: event.y }, onlyRelated);
    const hit = deps.dropAt(event.x, event.y, onlyRelated);
    if (!hit) return false;
    void deps.enqueue(async () => {
      const draft = deps.currentDraft();
      if (!draft || event.from >= event.to) return;
      await deps.save();
      if (deps.currentDraft() !== draft) return;
      const sourceId = draft.note.id,
        revision = draft.note.revision;
      const { targetId, branch, role } = hit;
      if (branch === 'related' || branch === 'prerequisite') {
        const isPrereq = branch === 'prerequisite';
        const existing = (await deps.request<Array<{ id: string; anchor: Anchor }>>('anchors', { id: sourceId })).find(
          item =>
            item.id === targetId &&
            (item.anchor.section ?? 'question') === event.section &&
            item.anchor.highlight === (isPrereq ? 'prerequisite' : 'related'),
        )?.anchor;
        await deps.request('setDirectedHighlight', {
          sourceId,
          targetId,
          from: event.from,
          to: event.to,
          section: event.section,
          revision,
          ...(isPrereq ? { prerequisite: role === 'parent' ? 'parent' : 'child' } : { relation: role }),
        });
        deps.recordUndo({
          run: async applied => {
            await deps.save();
            if (existing) {
              const start = existing.start ?? 0;
              await deps.request('setDirectedHighlight', {
                sourceId,
                targetId,
                from: start,
                to: start + existing.quote.length,
                section: existing.section ?? 'question',
                revision: deps.currentDraft()?.note.id === sourceId ? deps.currentDraft()!.note.revision : revision,
                ...(isPrereq ? { prerequisite: true } : {}),
              });
            } else {
              await deps.request('removeHighlight', {
                id: targetId,
                sourceId,
                ...(isPrereq ? { prerequisite: true } : {}),
              });
            }
            applied();
            await deps.refreshAfterLink('memory');
          },
        });
        await deps.refreshAfterLink('memory');
        return;
      }
      const target = await deps.request<Material | null>('get', { id: targetId });
      const previousAnchor = target?.anchor ?? null;
      const previousSourceId = target?.sourceId ?? null;
      await deps.request('setAnchor', {
        id: targetId,
        from: event.from,
        to: event.to,
        section: event.section,
        sourceId,
        sourceRevision: revision,
      });
      deps.recordUndo({
        run: async applied => {
          await deps.save();
          if (previousAnchor && previousSourceId) {
            const start = previousAnchor.start ?? 0;
            const prevSource = await deps.request<Material | null>('get', { id: previousSourceId });
            await deps.request('setAnchor', {
              id: targetId,
              from: start,
              to: start + previousAnchor.quote.length,
              section: previousAnchor.section ?? 'question',
              sourceId: previousSourceId,
              sourceRevision: prevSource?.revision ?? revision,
            });
          } else {
            await deps.request('removeHighlight', { id: targetId });
          }
          applied();
          await deps.refreshAnchors();
        },
      });
      await deps.refreshAnchors();
    });
    return true;
  };
}
