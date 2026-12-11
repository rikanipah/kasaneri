/** 关联树操作、直属卡放置、高亮关联/先修选卡与图片遮挡视图刷新。 */
import { t } from '../../core/i18n';
import type { ImageOcclusionUndo } from '../../core/image-occlusion';
import type { ActionName, Material, MemoryBranch } from '../../core/model';
import type { RelationRequest } from '../../data/contracts';
import type { DirectoryMoveActions, DirectoryMoveRequest } from '../../data/directory-moves';
import type { CardBrowser } from '../browser';
import type { DirectoryTree } from '../trees';
import type { UndoEntry } from '../primitives';
import type { Draft } from '../primitives';
import type { WorkspaceEditor } from './workspace-editor';

export type DirectPlacement = DirectoryMoveActions['placeDirectCards']['input'];

export interface RelationsBridgeDeps {
  mode: string;
  services: {
    request: <T = unknown>(action: ActionName, payload?: any) => Promise<T>;
    directoryMove: DirectoryMoveRequest;
    relationRequest: RelationRequest;
    enqueue: (action: () => Promise<void>) => Promise<void>;
    save: () => Promise<void>;
    message: (text: string) => void;
    recordUndo: (entry: UndoEntry) => void;
  };
  views: {
    workspaceEditor: WorkspaceEditor;
    tree: () => DirectoryTree;
    browser: () => CardBrowser;
    relationsPanel: () => {
      openPicker: (id: string, kind: 'related' | 'memory', onPick: (targetId: string) => void) => void;
    };
  };
  navigation: {
    setActiveFolderId: (id: string | null) => void;
    open: (id: string, source?: any, force?: boolean, treeScroll?: 'center' | 'preserve' | 'selected') => Promise<void>;
    renderBreadcrumbs: (note: Material) => Promise<void>;
  };
  refresh: {
    zoneTree: () => Promise<void>;
    relations: () => Promise<void>;
    anchors: () => Promise<void>;
    prerequisiteQueues: () => Promise<void>;
  };
}

export function createRelationsBridge(groupedDeps: RelationsBridgeDeps) {
  const deps = {
    mode: groupedDeps.mode,
    ...groupedDeps.services,
    ...groupedDeps.views,
    ...groupedDeps.navigation,
    refreshZoneTree: groupedDeps.refresh.zoneTree,
    refreshRelations: groupedDeps.refresh.relations,
    refreshAnchors: groupedDeps.refresh.anchors,
    refreshPrerequisiteQueues: groupedDeps.refresh.prerequisiteQueues,
  };
  async function refreshOcclusionViews(sourceId: string, undo: ImageOcclusionUndo, undone = false): Promise<void> {
    const changed = new Set([...undo.created, ...undo.changes.map(change => change.id)]);
    for (const id of changed) deps.workspaceEditor.forgetDraft(id);
    const id = deps.workspaceEditor.current?.note.id;
    if (id && changed.has(id)) {
      const next = undone && undo.created.includes(id) ? sourceId : id;
      await deps.open(next, undefined, true, 'preserve');
    }
    const source = await deps.request<Material | null>('get', { id: sourceId });
    await deps.tree().refresh([source?.parentId ?? null, sourceId]);
    const browser = deps.browser();
    if (browser.visible) {
      for (const cid of changed) await browser.reloadEdit(cid);
      void browser.refresh();
    }
    await deps.refreshPrerequisiteQueues();
  }

  async function refreshAfterLink(kind: 'memory' | 'related') {
    if (kind === 'memory') await deps.refreshPrerequisiteQueues();
    await deps.refreshRelations();
    await deps.refreshAnchors();
  }

  async function applyDirectPlacement(input: DirectPlacement): Promise<boolean> {
    const change = await deps.directoryMove('placeDirectCards', input);
    if (!change.undo) return false;
    const refresh = async (parents: Array<string | null>) => {
      if (deps.mode === 'review' || deps.mode === 'system') await deps.refreshZoneTree();
      else await deps.tree().refresh(parents);
      const draft = deps.workspaceEditor.current;
      if (draft) {
        const live = await deps.request<Material | null>('get', { id: draft.note.id });
        if (live) {
          draft.note = live;
          deps.setActiveFolderId(live.folderId);
          await deps.renderBreadcrumbs(live);
        }
      }
      await refreshAfterLink('memory');
      if (deps.browser().visible) void deps.browser().refresh();
    };
    const undo = change.undo;
    deps.recordUndo({
      run: async complete => {
        await deps.save();
        const undone = await deps.directoryMove('undoDirectCards', undo);
        complete();
        await refresh(undone.affectedParents);
      },
    });
    await refresh(change.affectedParents);
    return true;
  }

  function pickDirectCard(
    targetId: string,
    zone: DirectPlacement['zone'],
    selection?: { draft: Draft; section: 'question' | 'answer'; from: number; to: number },
  ): void {
    const selectedText =
      selection && (selection.section === 'answer' ? selection.draft.answer : selection.draft.content);
    void window.reading
      .pickCard({ sourceId: targetId, kind: 'related', scope: 'all' })
      .then(id => {
        if (!id) return;
        return deps.enqueue(async () => {
          if (selection && deps.workspaceEditor.current !== selection.draft) return;
          await deps.save();
          const input: DirectPlacement = { ids: [id], targetId, zone };
          if (selection) {
            const { draft, section, from, to } = selection;
            if ((section === 'answer' ? draft.answer : draft.content) !== selectedText)
              throw Error(t('来源正文已改变，请重新选择。'));
            input.anchor = { section, from, to, sourceRevision: draft.note.revision };
          }
          await applyDirectPlacement(input);
        });
      })
      .catch(
        error =>
          void deps.enqueue(async () => {
            throw error;
          }),
      );
  }

  async function relateMemoryCards(
    ids: string[],
    targetId: string,
    zone: 'parent' | 'sibling' | 'child',
    branch: MemoryBranch,
  ): Promise<boolean> {
    let applied = false;
    await deps.enqueue(async () => {
      try {
        if (branch === 'memory') {
          await deps.save();
          applied = await applyDirectPlacement({ ids, targetId, zone });
          return;
        }
        if (branch === 'related') {
          for (const id of ids)
            await deps.relationRequest('addRelatedCard', { id: targetId, targetId: id, relation: zone });
        } else {
          if (zone === 'sibling') return;
          await deps.relationRequest('addMemoryPrerequisites', { id: targetId, targetIds: ids, role: zone });
        }
        applied = true;
        await refreshAfterLink('memory');
      } catch (cause) {
        const error = cause instanceof Error ? cause.message : String(cause);
        deps.message(error.replace(/^Error invoking remote method 'reading:request': Error: /, ''));
      }
    });
    return applied;
  }

  function pickDirectedRelatedCard(
    draft: Draft,
    section: 'question' | 'answer',
    from: number,
    to: number,
    relation: 'parent' | 'sibling' | 'child',
  ): void {
    deps.relationsPanel().openPicker(draft.note.id, 'related', targetId => {
      void deps.enqueue(async () => {
        if (deps.workspaceEditor.current !== draft) return;
        await deps.save();
        await deps.request('setDirectedHighlight', {
          sourceId: draft.note.id,
          targetId,
          from,
          to,
          section,
          revision: draft.note.revision,
          relation,
        });
        await refreshAfterLink('memory');
      });
    });
  }

  function pickHighlightedPrerequisite(
    draft: Draft,
    section: 'question' | 'answer',
    from: number,
    to: number,
    role: 'parent' | 'child',
  ): void {
    const text = section === 'answer' ? draft.answer : draft.content;
    deps.relationsPanel().openPicker(draft.note.id, 'memory', targetId => {
      void deps.enqueue(async () => {
        if (deps.workspaceEditor.current !== draft) return;
        await deps.save();
        if ((section === 'answer' ? draft.answer : draft.content) !== text)
          throw Error(t('来源正文已改变，请重新选择。'));
        await deps.request('setDirectedHighlight', {
          sourceId: draft.note.id,
          targetId,
          from,
          to,
          section,
          revision: draft.note.revision,
          prerequisite: role,
        });
        await refreshAfterLink('memory');
      });
    });
  }

  return {
    refreshOcclusionViews,
    refreshAfterLink,
    applyDirectPlacement,
    pickDirectCard,
    relateMemoryCards,
    pickDirectedRelatedCard,
    pickHighlightedPrerequisite,
  };
}
