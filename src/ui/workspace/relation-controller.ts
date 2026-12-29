/** 主工作区节点与关系控制器：装配节点增删改、移动选择器、锚点动作与关系桥接。 */
import type { Material, TreeNode } from '../../core/model';
import { openMovePicker, openSelectionMenu } from '../browser';
import type { DirectoryTree } from '../trees';
import type { createAppBrowser } from './app-browser';
import { createAnchorActions } from './anchor-actions';
import type { createEditorMounter } from './app-editor-mount';
import { createRelationsBridge } from './app-relations';
import type { createUndoBridge } from './app-undo';
import type { createCardCreators } from './card-creation';
import type { WorkspaceCore } from './kernel-state';
import {
  createTopicInDefaultFolder as createTopicInDefaultFolderAction,
  newNode as newNodeAction,
  recordCreation as recordCreationAction,
  saveName as saveNameAction,
} from './node-actions';
import { createNodeOperations } from './node-operations';
import type { StudySession } from './session';
import type { WorkspaceEditor } from './workspace-editor';

export interface EditorBaseLayer {
  workspaceEditor: WorkspaceEditor;
  session: StudySession;
  editorMount: ReturnType<typeof createEditorMounter>;
  undo: ReturnType<typeof createUndoBridge>;
  renderBreadcrumbs: (note: Material) => Promise<void>;
  refreshAnchors: () => Promise<void>;
  cardCreators: ReturnType<typeof createCardCreators>;
}

export interface RelationDownstream {
  tree: () => DirectoryTree;
  browser: () => ReturnType<typeof createAppBrowser>;
  panels: () => {
    refreshCounts: () => Promise<void>;
    refreshPrerequisiteQueues: () => Promise<void>;
  };
  relationsPanel: () => {
    focusCard: (id: string, reveal?: boolean) => void;
    focusedCardId: () => string | null;
    openPicker: (
      id: string,
      kind: 'memory' | 'related',
      onPick: (targetId: string) => Promise<void> | void,
      scope?: 'all' | 'child' | 'parent' | 'sibling',
    ) => void;
  };
  refreshRelations: () => Promise<void>;
  refreshZoneTree: () => Promise<void>;
}

/** 装配节点操作、锚点菜单与记忆关系面板。 */
export function mountRelationController(k: WorkspaceCore, editor: EditorBaseLayer, downstream: RelationDownstream) {
  const { request, studyRequest, directoryMove, trashRequest, relationRequest, enqueue, message } = k;
  const { workspaceEditor, session, editorMount, undo, renderBreadcrumbs, refreshAnchors, cardCreators } = editor;
  const save = (): Promise<void> => workspaceEditor.save();

  const nodeActionsDeps = {
    services: {
      ask: k.ask,
      request,
      enqueue,
      save,
      open: editorMount.open,
      breadcrumbs: renderBreadcrumbs,
      emptyWorkspace: editorMount.emptyWorkspace,
      recordUndo: (entry: { run: (applied: () => void) => Promise<void> }) => undo.recordUndo(entry),
    },
    views: {
      tree: {
        refresh: (ids: Array<string | null>, extra?: string | null) =>
          downstream.tree().refresh(ids, extra ?? undefined),
        reveal: (id: string) => downstream.tree().reveal(id),
        update: (node: TreeNode) => downstream.tree().update(node),
      },
      browser: {
        get visible() {
          return downstream.browser().visible;
        },
        close: () => downstream.browser().close(),
        refresh: () => downstream.browser().refresh(),
        showCreated: (id: string) => downstream.browser().showCreated(id),
      },
      session,
    },
    editor: {
      currentCardId: () => workspaceEditor.current?.note.id ?? null,
      currentNote: () => workspaceEditor.current?.note ?? null,
      focusEditor: () => workspaceEditor.editors?.question.focus(),
      getDraft: (id: string) => workspaceEditor.getDraft(id),
      forgetDraft: (id: string) => workspaceEditor.forgetDraft(id),
    },
    state: {
      activeFolderId: () => k.activeFolderId,
      setActiveFolder: (id: string | null) => {
        k.activeFolderId = id;
      },
    },
    refresh: {
      anchors: refreshAnchors,
      relations: () => downstream.refreshRelations(),
      counts: () => downstream.panels().refreshCounts(),
    },
  };
  const newNode = (
    kind: 'folder' | 'topic' | 'material' | 'cloze',
    parentId: string | null,
    content?: Parameters<typeof newNodeAction>[3],
    anchor?: Parameters<typeof newNodeAction>[4],
    options?: Parameters<typeof newNodeAction>[5],
  ) => newNodeAction(nodeActionsDeps, kind, parentId, content, anchor, options);
  const saveName = (node: TreeNode, title: string) => saveNameAction(nodeActionsDeps, node, title);
  const recordCreation = (node: TreeNode) => recordCreationAction(nodeActionsDeps, node);
  const createTopicInDefaultFolder = (content?: Parameters<typeof createTopicInDefaultFolderAction>[1]) =>
    createTopicInDefaultFolderAction(nodeActionsDeps, content);

  const nodeOps = createNodeOperations({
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
          return downstream.tree().nodes;
        },
        refresh: (ids, extra) => downstream.tree().refresh(ids, extra ?? undefined),
        reveal: id => downstream.tree().reveal(id),
        selectMany: ids => downstream.tree().selectMany(ids),
      },
      browser: {
        get visible() {
          return downstream.browser().visible;
        },
        refresh: () => downstream.browser().refresh(),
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
      emit: event => k.bus.emit(event),
    },
  });

  const movePickerDeps = {
    services: {
      request,
      enqueue,
      save,
      message,
      ask: k.ask,
      evaluateTodo:
        k.windowFlags.mode === 'main' && !k.soloWindow
          ? (ids: string[]) =>
              void enqueue(async () => {
                try {
                  await session.start('reading', undefined, ids);
                } catch (error) {
                  message(error instanceof Error ? error.message : String(error));
                }
              })
          : undefined,
    },
    tree: {
      selectedForMove: (node: TreeNode) => downstream.tree().selectedForMove(node),
      refresh: (ids: Array<string | null>) => downstream.tree().refresh(ids),
      moveNode: nodeOps.moveNode,
      moveGroup: (ids: string[], parentId: string | null, peerId?: string, includeFolders?: boolean) =>
        nodeOps.moveGroup(ids, parentId, peerId, includeFolders),
    },
    state: {
      recordUndo: (entry: { run: (applied: () => void) => Promise<void> }) => undo.recordUndo(entry),
      recordCreation,
      forgetDraft: (id: string) => workspaceEditor.forgetDraft(id),
      browser: {
        get visible() {
          return downstream.browser().visible;
        },
        refresh: () => downstream.browser().refresh(),
      },
      confirmDelete: () => !!k.configuration.settings.confirmDelete,
    },
    refresh: {
      anchors: refreshAnchors,
      relations: () => downstream.refreshRelations(),
      counts: () => downstream.panels().refreshCounts(),
      afterDirectoryRemoval: nodeOps.refreshAfterDirectoryRemoval,
    },
  };
  const showMovePicker = (node: TreeNode) => openMovePicker(movePickerDeps, node);
  const showSelectionMenu = (nodes: TreeNode[], event: MouseEvent) => openSelectionMenu(movePickerDeps, nodes, event);

  let relations!: ReturnType<typeof createRelationsBridge>;
  const anchorActions = createAnchorActions({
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
        visible: () => downstream.browser().visible,
        reloadEdit: id => downstream.browser().reloadEdit(id),
        refresh: () => downstream.browser().refresh(),
      },
      focusInMemoryTree: id => downstream.relationsPanel().focusCard(id),
      memoryFocus: () => downstream.relationsPanel().focusedCardId(),
      systemZone: () => k.windowFlags.mode === 'system',
    },
    relations: {
      pickRelatedCard: (draft, section, from, to, relation) =>
        relations.pickDirectedRelatedCard(draft, section, from, to, relation),
      pickDirectCard: (draft, section, from, to, role) =>
        relations.pickDirectCard(draft.note.id, role, { draft, section, from, to }),
      createDirectCard: (draft, section, from, to, role, kind) => {
        const sectionEditor = workspaceEditor.editors?.[section] ?? null;
        if (role === 'parent') {
          void cardCreators.createParentAbove(kind, draft, section, from, to, true);
          return;
        }
        if (kind === 'topic') {
          const anchor =
            section === 'answer' || draft.note.kind !== 'cloze'
              ? { from, to, section, revision: draft.note.revision }
              : undefined;
          void newNode('topic', draft.note.id, sectionEditor?.selectedDocument(), anchor);
          return;
        }
        void cardCreators.createExcerpt(
          draft,
          section,
          kind === 'cloze' ? 'cloze' : 'extract',
          from,
          to,
          sectionEditor?.selectedDocument(),
          true,
        );
      },
      placeDirectCard: (id, targetId, zone) => relations.applyDirectPlacement({ ids: [id], targetId, zone }),
      pickPrerequisite: (draft, section, from, to, role) =>
        relations.pickHighlightedPrerequisite(draft, section, from, to, role),
    },
    refresh: {
      anchors: refreshAnchors,
      emit: event => k.bus.emit(event),
      memory: () => relations.refreshAfterLink('memory'),
    },
  });

  relations = createRelationsBridge({
    mode: k.windowFlags.mode,
    services: { request, directoryMove, relationRequest, enqueue, save, message, recordUndo: undo.recordUndo },
    views: {
      workspaceEditor,
      tree: () => downstream.tree(),
      browser: () => downstream.browser(),
      relationsPanel: () => downstream.relationsPanel(),
    },
    navigation: {
      setActiveFolderId: id => {
        k.activeFolderId = id;
      },
      open: editorMount.open,
      renderBreadcrumbs,
    },
    refresh: {
      zoneTree: () => downstream.refreshZoneTree(),
      relations: () => downstream.refreshRelations(),
      anchors: refreshAnchors,
      prerequisiteQueues: () => downstream.panels().refreshPrerequisiteQueues(),
    },
  });

  return {
    nodeActionsDeps,
    newNode,
    saveName,
    recordCreation,
    createTopicInDefaultFolder,
    nodeOps,
    movePickerDeps,
    showMovePicker,
    showSelectionMenu,
    anchorActions,
    relations,
  };
}
