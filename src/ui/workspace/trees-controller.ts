/** 主工作区树控制器：装配待办/复习/体系目录树、遍历条与快速切换器。 */
import type { TreeNode } from '../../core/model';
import { createZoneTreeAdapter, mountZoneTriage } from '../../features/zone-tree';
import { chooseMoveFolder, createLinkPicker, mountSwitcher } from '../browser';
import { positionMenu } from '../primitives';
import { DirectoryTree } from '../trees';
import { bindDirectoryControls } from './app-panels';
import type { AppKernel } from './kernel-state';

/** 装配分区树、目录树、遍历条与导航切换器。 */
export function mountTreesController(k: AppKernel): void {
  const { $, request, studyRequest, enqueue, message, zone } = k;
  const workspaceEditor = k.slot('workspaceEditor');
  const session = k.slot('session');
  const editorMount = k.slot('editorMount');
  const undo = k.slot('undo');
  const nodeOps = k.slot('nodeOps');
  const movePickerDeps = k.slot('movePickerDeps');
  const save = () => workspaceEditor.save();
  const directoryPane = $<HTMLDetailsElement>('directory-tree-pane');
  const directoryToggle = $<HTMLButtonElement>('directory-toggle-all');

  const zoneTriage = (k.zoneTriage = zone
    ? mountZoneTriage(zone, $('zone-triage-bar'), {
        request,
        enqueue,
        ask: k.ask,
        save,
        message,
        recordUndo: undo.recordUndo,
        open: id => editorMount.open(id, undefined, false, 'center'),
        changed: async id => {
          await k.slot('refreshZoneTree')();
          if (id) await k.slot('tree').reveal(id);
          await k.slot('panels').refreshStudyView(false);
        },
        beforeStart: async () => {
          if (session.study) await session.stop();
        },
      })
    : null);

  const zoneTree = (k.zoneTree = zone
    ? createZoneTreeAdapter(zone, {
        request,
        enqueue,
        ask: k.ask,
        positionMenu,
        openCardInfo: id => k.slot('openCardInfo')(id),
        recordUndo: undo.recordUndo,
        confirmDelete: () => k.configuration.settings.confirmZoneDelete !== false,
        disableConfirmDelete: async () => {
          k.configuration = await studyRequest('configSave', {
            settings: { ...k.configuration.settings, confirmZoneDelete: false },
            shortcuts: k.configuration.shortcuts,
          });
          k.slot('panels').applyConfiguration();
        },
        openDeckSettings: node => k.slot('panels').openDeckSettings(node.id, node),
        openDeckStatistics: node => k.slot('openStatistics')(node.id),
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
        focusSystemCard: async id => {
          await save();
          await window.reading.openSystemWindow(id);
        },
        startTriage: zoneTriage ? node => zoneTriage.start(node) : undefined,
        pick: (folders, excluded, root, move) =>
          chooseMoveFolder(movePickerDeps, id => move(id || null), { folders, excluded, root }),
        changed: async id => {
          await k.slot('refreshZoneTree')();
          if (id) await k.slot('tree').reveal(id);
          await k.slot('panels').refreshStudyView(false);
        },
      })
    : null);

  const renameTreeNode = k.bind('renameTreeNode', (node: TreeNode) => {
    if (zoneTree && node.kind === 'folder') zoneTree.rename(node);
    else void editorMount.rename(node);
  });

  const tree = k.bind(
    'tree',
    new DirectoryTree(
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
              const browser = k.slot('browser');
              if (browser.visible) browser.filterFolder(node.id);
            } else await editorMount.open(node.id, undefined, false, 'selected');
          }),
        context: (node, event) => {
          if (zoneTree) zoneTree.context(node, node ? tree.selectedForMove(node) : [], event);
          else k.slot('contextMenu')(node, event);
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
        previewOutside: drag => k.slot('relationsPanel').previewDirectoryDrop(drag),
        dropOutside: (ids, x, y) => k.slot('relationsPanel').dropFromDirectory(ids, x, y),
      },
      directoryToggle,
      zoneTree
        ? { request: zoneTree.request, pinnedRootId: zoneTree.pinnedRootId, allowCardNesting: zone !== 'review' }
        : {},
    ),
  );
  tree.setCountsMode(zoneTree?.countsMode ?? 'reading');
  if (zoneTree) {
    $('directory-tree-title').textContent = zoneTree.title;
    document.querySelector<HTMLElement>('[popovertarget="directory-filters"]')!.hidden = true;
  }

  k.bind(
    'directoryPanel',
    bindDirectoryControls({
      services: { el: $, request, enqueue, message },
      tree: { tree, directoryPane, directoryToggle, zoneSearch: zoneTree?.search },
      navigation: {
        soloBrowser: k.soloBrowser,
        open: editorMount.open,
        openMemoryCard: id => k.slot('panels').cardMenus.openMemoryCard(id),
      },
    }),
  );

  k.bind('switcher', mountSwitcher({ request, enqueue, open: editorMount.open, error: message }));
  k.bind('showLinkPicker', createLinkPicker({ request, enqueue, open: editorMount.open }));
  k.bind('navigateBack', async () => {
    await k.navHistory.back(id => editorMount.open(id));
  });
  k.bind('navigateForward', async () => {
    await k.navHistory.forward(id => editorMount.open(id));
  });
}
