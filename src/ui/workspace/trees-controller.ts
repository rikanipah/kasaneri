/** 主工作区树控制器：装配待办/复习/体系目录树、遍历条与快速切换器。 */
import type { TreeNode } from '../../core/model';
import { createZoneTreeAdapter, mountZoneTriage } from '../../features/zone-tree';
import { chooseMoveFolder, createLinkPicker, mountSwitcher } from '../browser';
import { positionMenu } from '../primitives';
import { DirectoryTree, mountTreeSort } from '../trees';
import { bindDirectoryControls } from './app-panels';
import type { CardEditorLayer } from './card-controller';
import type { WorkspaceCore } from './kernel-state';
import type { ShellLayer } from './refresh-controller';

export interface TreesLayer {
  readonly zoneTriage: ReturnType<typeof mountZoneTriage> | null;
  readonly zoneTree: ReturnType<typeof createZoneTreeAdapter> | null;
  readonly renameTreeNode: (node: TreeNode) => void;
  readonly tree: DirectoryTree;
  readonly directoryPanel: ReturnType<typeof bindDirectoryControls>;
  readonly switcher: ReturnType<typeof mountSwitcher>;
  readonly showLinkPicker: ReturnType<typeof createLinkPicker>;
  readonly navigateBack: () => Promise<void>;
  readonly navigateForward: () => Promise<void>;
}

/** 装配分区树、目录树、遍历条与导航切换器。 */
export function mountTreesController(k: WorkspaceCore, card: CardEditorLayer, getShell: () => ShellLayer): TreesLayer {
  const { $, request, studyRequest, enqueue, message, zone } = k;
  const { workspaceEditor, session, editorMount, undo, nodeOps, movePickerDeps, relationsPanel } = card;
  const save = () => workspaceEditor.save();
  const directoryPane = $<HTMLDetailsElement>('directory-tree-pane');
  const directoryToggle = $<HTMLButtonElement>('directory-toggle-all');

  const zoneTriage = zone
    ? mountZoneTriage(zone, $('zone-triage-bar'), {
        request,
        enqueue,
        ask: k.ask,
        save,
        message,
        recordUndo: undo.recordUndo,
        open: id => editorMount.open(id, undefined, false, 'center'),
        changed: async id => {
          await getShell().refreshZoneTree();
          if (id) await tree.reveal(id);
          await getShell().panels.refreshStudyView(false);
        },
        beforeStart: async () => {
          if (session.study) await session.stop();
        },
      })
    : null;

  const zoneTree = zone
    ? createZoneTreeAdapter(zone, {
        request,
        enqueue,
        ask: k.ask,
        positionMenu,
        openCardInfo: id => getShell().openCardInfo(id),
        recordUndo: undo.recordUndo,
        confirmDelete: () => k.configuration.settings.confirmZoneDelete !== false,
        disableConfirmDelete: async () => {
          k.configuration = await studyRequest('configSave', {
            settings: { ...k.configuration.settings, confirmZoneDelete: false },
            shortcuts: k.configuration.shortcuts,
          });
          getShell().panels.applyConfiguration();
        },
        openDeckSettings: node => getShell().panels.openDeckSettings(node.id, node),
        openDeckStatistics: node => getShell().openStatistics(node.id),
        renameCard: node => editorMount.rename(node),
        removeCard: async node => {
          await nodeOps.remove(node, 'branch');
          await enqueue(async () => {
            await zoneTriage?.refreshQueue();
          });
        },
        focusTodoCard: async id => {
          await save();
          await window.reading.focusTodoCard(id);
        },
        createCard: async id => {
          if (zone === 'review') {
            await enqueue(async () => {
              await save();
              await window.reading.openAddCardWindow(id);
            });
          } else {
            await card.newNode('material', 'folder:unfiled', undefined, undefined, { systemFolderId: id });
          }
        },
        startTriage: zoneTriage ? node => zoneTriage.start(node) : undefined,
        pick: (folders, excluded, root, move) =>
          chooseMoveFolder(movePickerDeps, id => move(id || null), { folders, excluded, root }),
        changed: async id => {
          await getShell().refreshZoneTree();
          if (id) await tree.reveal(id);
          await getShell().panels.refreshStudyView(false);
        },
      })
    : null;

  const renameTreeNode = (node: TreeNode) => {
    if (zoneTree && node.kind === 'folder') zoneTree.rename(node);
    else void editorMount.rename(node);
  };

  const tree = new DirectoryTree(
    $('tree'),
    {
      select: node =>
        void enqueue(async () => {
          if (node.kind === 'folder') {
            if (tree.selectedNode()?.id !== node.id) return;
            if (zoneTree) {
              if (zone === 'review') k.activeReviewDeckId = node.id;
              return;
            }
            k.activeFolderId = node.id;
            const browser = getShell().browser;
            if (browser.visible) browser.filterFolder(node.id);
          } else await editorMount.open(node.id, undefined, false, 'selected');
        }),
      context: (node, event) => {
        if (zoneTree) zoneTree.context(node, node ? tree.selectedForMove(node) : [], event);
        else if (node?.kind === 'folder')
          getShell().contextMenu(node, event, false, [
            ['待办设置', () => void getShell().panels.openPreferences('reading', node)],
          ]);
        else getShell().contextMenu(node, event);
      },
      rename: renameTreeNode,
      move: (nodes, parentId, peerId, allowCardParent, afterPeer) =>
        void enqueue(() =>
          zoneTree
            ? zoneTree.move(nodes, parentId, peerId, afterPeer)
            : nodeOps.moveGroup(
                nodes.map(node => node.id),
                parentId,
                peerId,
                true,
                allowCardParent,
                afterPeer,
              ),
        ),
      moveAsParent: (nodes, target) =>
        zoneTree ? zoneTree.moveAsParent(nodes, target) : nodeOps.moveAsParent(nodes, target),
      deselect: () => {
        if (zone) k.activeReviewDeckId = undefined;
        else k.activeFolderId = null;
      },
      previewOutside: drag => relationsPanel.previewDirectoryDrop(drag),
      dropOutside: (ids, x, y) => relationsPanel.dropFromDirectory(ids, x, y),
    },
    directoryToggle,
    zoneTree
      ? { request: zoneTree.request, pinnedRootId: zoneTree.pinnedRootId, allowCardNesting: zone !== 'review' }
      : { branchCreated: true },
  );
  tree.setCountsMode(zoneTree?.countsMode ?? 'reading');
  if (zoneTree && zone) {
    mountTreeSort(directoryPane, zone, order => {
      const wasByDueDate = tree.byDueDate;
      tree.setOrder(order);
      if (!wasByDueDate && tree.byDueDate && tree.nodes.size) void enqueue(() => tree.refreshOpenBranches());
    });
    $('directory-tree-title').textContent = zoneTree.title;
    document.querySelector<HTMLElement>('[popovertarget="directory-filters"]')!.hidden = true;
  }

  const directoryPanel = bindDirectoryControls({
    services: { el: $, request, enqueue, message },
    tree: { tree, directoryPane, directoryToggle, zoneSearch: zoneTree?.search },
    navigation: {
      soloBrowser: k.soloBrowser,
      open: editorMount.open,
      openMemoryCard: id => getShell().panels.cardMenus.openMemoryCard(id),
    },
  });

  const switcher = mountSwitcher({ request, enqueue, open: editorMount.open, error: message });
  const showLinkPicker = createLinkPicker({ request, enqueue, open: editorMount.open });
  const navigateBack = async () => {
    await k.navHistory.back(id => editorMount.open(id));
  };
  const navigateForward = async () => {
    await k.navHistory.forward(id => editorMount.open(id));
  };

  return {
    zoneTriage,
    zoneTree,
    renameTreeNode,
    tree,
    directoryPanel,
    switcher,
    showLinkPicker,
    navigateBack,
    navigateForward,
  };
}
