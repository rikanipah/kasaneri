/** 主工作区节点与关系控制器：装配节点增删改、移动选择器、锚点动作与关系桥接。 */
import type { TreeNode } from '../../core/model';
import { openMovePicker, openSelectionMenu } from '../browser';
import { createAnchorActions } from './anchor-actions';
import { createRelationsBridge } from './app-relations';
import type { AppKernel } from './kernel-state';
import {
  createTopicInDefaultFolder as createTopicInDefaultFolderAction,
  newNode as newNodeAction,
  recordCreation as recordCreationAction,
  saveName as saveNameAction,
} from './node-actions';
import { createNodeOperations } from './node-operations';

/** 装配节点操作、锚点菜单与记忆关系面板。 */
export function mountRelationController(k: AppKernel): void {
  const { request, studyRequest, directoryMove, trashRequest, relationRequest, enqueue, message } = k;
  const workspaceEditor = k.slot('workspaceEditor');
  const session = k.slot('session');
  const editorMount = k.slot('editorMount');
  const undo = k.slot('undo');
  const renderBreadcrumbs = k.slot('renderBreadcrumbs');
  const refreshAnchors = k.slot('refreshAnchors');
  const cardCreators = k.slot('cardCreators');
  const save = (): Promise<void> => workspaceEditor.save();

  const nodeActionsDeps = k.bind('nodeActionsDeps', {
    services: {
      ask: k.ask,
      request,
      enqueue,
      save,
      open: editorMount.open,
      breadcrumbs: renderBreadcrumbs,
      emptyWorkspace: editorMount.emptyWorkspace,
      recordUndo: entry => undo.recordUndo(entry),
    },
    views: {
      tree: {
        refresh: (ids, extra) => k.slot('tree').refresh(ids, extra),
        reveal: id => k.slot('tree').reveal(id),
        update: node => k.slot('tree').update(node),
      },
      browser: {
        get visible() {
          return k.slot('browser').visible;
        },
        close: () => k.slot('browser').close(),
        refresh: () => k.slot('browser').refresh(),
        showCreated: id => k.slot('browser').showCreated(id),
      },
      session,
    },
    editor: {
      currentCardId: () => workspaceEditor.current?.note.id ?? null,
      currentNote: () => workspaceEditor.current?.note ?? null,
      focusEditor: () => workspaceEditor.editors?.question.focus(),
      getDraft: id => workspaceEditor.getDraft(id),
      forgetDraft: id => workspaceEditor.forgetDraft(id),
    },
    state: {
      activeFolderId: () => k.activeFolderId,
      setActiveFolder: id => {
        k.activeFolderId = id;
      },
    },
    refresh: {
      anchors: refreshAnchors,
      relations: () => k.slot('refreshRelations')(),
      counts: () => k.slot('panels').refreshCounts(),
    },
  });
  const newNode = k.bind('newNode', (kind, parentId, content, anchor, options) =>
    newNodeAction(nodeActionsDeps, kind, parentId, content, anchor, options),
  );
  k.bind('saveName', (node, title) => saveNameAction(nodeActionsDeps, node, title));
  const recordCreation = k.bind('recordCreation', node => recordCreationAction(nodeActionsDeps, node));
  k.bind('createTopicInDefaultFolder', content => createTopicInDefaultFolderAction(nodeActionsDeps, content));

  const nodeOps = k.bind(
    'nodeOps',
    createNodeOperations({
      services: {
        request,
        directoryMove,
        trashRequest,
        studyRequest,
        enqueue,
        save,
        open: editorMount.open,
        ask: k.ask,
        message,
        recordUndo: entry => undo.recordUndo(entry),
      },
      views: {
        session,
        tree: {
          get nodes() {
            return k.slot('tree').nodes;
          },
          refresh: (ids, extra) => k.slot('tree').refresh(ids, extra ?? undefined),
          reveal: id => k.slot('tree').reveal(id),
          selectMany: ids => k.slot('tree').selectMany(ids),
        },
        browser: {
          get visible() {
            return k.slot('browser').visible;
          },
          refresh: () => k.slot('browser').refresh(),
        },
      },
      editor: {
        currentDraft: () => workspaceEditor.current,
        clearWorkspace: () => workspaceEditor.clear(),
        emptyWorkspace: editorMount.emptyWorkspace,
        forgetDraft: id => workspaceEditor.forgetDraft(id),
        renderBreadcrumbs,
      },
      state: {
        confirmDelete: () => !!k.configuration.settings.confirmDelete,
        activeFolderId: () => k.activeFolderId,
        setActiveFolderId: id => {
          k.activeFolderId = id;
        },
      },
      refresh: {
        anchors: refreshAnchors,
        relations: () => k.slot('refreshRelations')(),
        counts: () => k.slot('panels').refreshCounts(),
      },
    }),
  );

  const movePickerDeps = k.bind('movePickerDeps', {
    services: { request, enqueue, save, message, ask: k.ask },
    tree: {
      selectedForMove: node => k.slot('tree').selectedForMove(node),
      refresh: ids => k.slot('tree').refresh(ids),
      moveNode: nodeOps.moveNode,
      moveGroup: (ids, parentId, peerId, includeFolders) => nodeOps.moveGroup(ids, parentId, peerId, includeFolders),
    },
    state: {
      recordUndo: entry => undo.recordUndo(entry),
      recordCreation,
      forgetDraft: id => workspaceEditor.forgetDraft(id),
      browser: {
        get visible() {
          return k.slot('browser').visible;
        },
        refresh: () => k.slot('browser').refresh(),
      },
      confirmDelete: () => !!k.configuration.settings.confirmDelete,
    },
    refresh: {
      anchors: refreshAnchors,
      relations: () => k.slot('refreshRelations')(),
      counts: () => k.slot('panels').refreshCounts(),
      afterDirectoryRemoval: nodeOps.refreshAfterDirectoryRemoval,
    },
  });
  k.bind('showMovePicker', (node: TreeNode) => openMovePicker(movePickerDeps, node));
  k.bind('showSelectionMenu', (nodes: TreeNode[], event: MouseEvent) =>
    openSelectionMenu(movePickerDeps, nodes, event),
  );

  k.bind(
    'anchorActions',
    createAnchorActions({
      services: {
        request,
        enqueue,
        save,
        recordUndo: undo.recordUndo,
        open: (id, source, force) => editorMount.open(id, source, force, 'preserve'),
      },
      editor: {
        current: () => workspaceEditor.current,
        editorFor: section => workspaceEditor.editors?.[section] ?? null,
        forgetDraft: id => workspaceEditor.forgetDraft(id),
        isDirected: id => {
          const draft = workspaceEditor.current;
          return (
            !!draft &&
            (k.anchorCache.get(draft.note.id) ?? []).some(
              anchor => anchor.highlight === 'related' && anchor.nodeId === id,
            )
          );
        },
      },
      views: {
        browser: {
          visible: () => k.slot('browser').visible,
          hasUnsavedEdit: (id, content, answer) => k.slot('browser').hasUnsavedEdit(id, content, answer),
          reloadEdit: id => k.slot('browser').reloadEdit(id),
          refresh: () => k.slot('browser').refresh(),
        },
        focusInMemoryTree: id => k.slot('relationsPanel').focusCard(id),
        memoryFocus: () => k.slot('relationsPanel').focusedCardId(),
        systemZone: () => k.windowFlags.mode === 'system',
      },
      relations: {
        pickRelatedCard: (draft, section, from, to, relation) =>
          k.slot('relations').pickDirectedRelatedCard(draft, section, from, to, relation),
        pickDirectCard: (draft, section, from, to, role) =>
          k.slot('relations').pickDirectCard(draft.note.id, role, { draft, section, from, to }),
        createDirectCard: (draft, section, from, to, role, kind) => {
          const editor = workspaceEditor.editors?.[section] ?? null;
          if (role === 'parent') {
            void cardCreators.createParentAbove(kind, draft, section, from, to, true);
            return;
          }
          if (kind === 'topic') {
            const anchor =
              section === 'answer' || draft.note.kind !== 'cloze'
                ? { from, to, section, revision: draft.note.revision }
                : undefined;
            void newNode('topic', draft.note.id, editor?.selectedDocument(), anchor);
            return;
          }
          void cardCreators.createExcerpt(
            draft,
            section,
            kind === 'cloze' ? 'cloze' : 'extract',
            from,
            to,
            editor?.selectedDocument(),
            true,
          );
        },
        placeDirectCard: (id, targetId, zone) =>
          k.slot('relations').applyDirectPlacement({ ids: [id], targetId, zone }),
        pickPrerequisite: (draft, section, from, to, role) =>
          k.slot('relations').pickHighlightedPrerequisite(draft, section, from, to, role),
      },
      refresh: {
        anchors: refreshAnchors,
        relations: () => k.slot('refreshRelations')(),
        counts: () => k.slot('panels').refreshCounts(),
        memory: () => k.slot('relations').refreshAfterLink('memory'),
      },
    }),
  );

  k.bind(
    'relations',
    createRelationsBridge({
      mode: k.windowFlags.mode,
      services: { request, directoryMove, relationRequest, enqueue, save, message, recordUndo: undo.recordUndo },
      views: {
        workspaceEditor,
        tree: () => k.slot('tree'),
        browser: () => k.slot('browser'),
        relationsPanel: () => k.slot('relationsPanel'),
      },
      navigation: {
        setActiveFolderId: id => {
          k.activeFolderId = id;
        },
        open: editorMount.open,
        renderBreadcrumbs,
      },
      refresh: {
        zoneTree: () => k.slot('refreshZoneTree')(),
        relations: () => k.slot('refreshRelations')(),
        anchors: refreshAnchors,
        prerequisiteQueues: () => k.slot('panels').refreshPrerequisiteQueues(),
      },
    }),
  );
}
