/** 复习与体系目录的投影、搜索和容器操作。 */
import type { ZoneNameUndo } from '../../core/zone-name-undo';
import { t } from '../../core/i18n';
import {
  DEFAULT_REVIEW_DECK_ID,
  DEFAULT_SYSTEM_FOLDER_ID,
  type DirectoryBranch,
  type FolderCounts,
  type TreeNode,
  type ZoneContainerRemoval,
  type ZoneKind,
} from '../../core/model';
import { showZoneMenu, type ZoneMenuItem } from './menus';
import { buildContainerTargets, filterContainerTargets, mountZoneTriage, pushRecentTarget } from './triage';
export { buildContainerTargets, filterContainerTargets, mountZoneTriage, pushRecentTarget };

export const manifest = {
  id: 'zone-tree',
  title: '复习树与体系树',
  publicExports: [
    'manifest',
    'createZoneTreeAdapter',
    'mountZoneTriage',
    'buildContainerTargets',
    'filterContainerTargets',
    'pushRecentTarget',
  ],
  provides: ['ZoneTree'],
  consumes: [],
  emits: [],
  listens: [],
} as const;

type Options = {
  request: <T>(action: string, payload?: unknown) => Promise<T>;
  enqueue: (action: () => Promise<void>) => Promise<void>;
  ask: (
    title: string,
    initial: string,
    description?: string,
    options?: { onDontAsk?: () => Promise<void> },
  ) => Promise<string | null>;
  changed: (revealId?: string) => Promise<void>;
  pick: (
    folders: TreeNode[],
    excluded: Set<string>,
    root: boolean,
    move: (id: string | null) => Promise<void>,
  ) => Promise<void>;
  positionMenu: (menu: HTMLElement, event: MouseEvent) => void;
  openDeckSettings: (node: TreeNode) => Promise<void>;
  openCardInfo: (id: string) => Promise<void>;
  openDeckStatistics?: (node: TreeNode) => Promise<void>;
  renameCard?: (node: TreeNode) => Promise<void>;
  removeCard?: (node: TreeNode) => Promise<void>;
  focusTodoCard?: (id: string) => Promise<void>;
  createCard?: (containerId: string) => Promise<void>;
  startTriage?: (node: TreeNode) => Promise<void>;
  confirmDelete?: () => boolean;
  disableConfirmDelete?: () => Promise<void>;
  recordUndo?: (entry: { run: (applied: () => void) => Promise<void> }) => void;
};

const treeActions: Record<string, string> = {
  children: 'zoneChildren',
  directoryBranches: 'zoneBranches',
  directoryPath: 'zonePath',
};

export function createZoneTreeAdapter(zone: ZoneKind, options: Options) {
  const review = zone === 'review';
  const pinnedRootId = review ? DEFAULT_REVIEW_DECK_ID : DEFAULT_SYSTEM_FOLDER_ID;
  const write = <T>(action: string, payload: object) => options.request<T>(action, { ...payload, zone });
  const run = (action: () => Promise<void>) => void options.enqueue(action);

  const move = async (nodes: TreeNode[], parentId: string | null, peerId?: string, after = false) => {
    if (!nodes.length || nodes.some(node => node.id === pinnedRootId)) return;
    const folders = nodes.every(node => node.kind === 'folder');
    if (!folders && (!parentId || nodes.some(node => node.kind === 'folder'))) return;
    const selected = new Set(nodes.map(node => node.id));
    const branches = options.recordUndo ? await write<DirectoryBranch[]>('zoneBranches', {}) : [];
    const previous = branches.flatMap(branch => {
      const siblings = branch.items.filter(item => (folders ? item.kind === 'folder' : item.kind !== 'folder'));
      return siblings.flatMap((item, index) => {
        if (!selected.has(item.id)) return [];
        const next = siblings[index + 1];
        const prior = next
          ? undefined
          : siblings
              .slice(0, index)
              .reverse()
              .find(sibling => !selected.has(sibling.id));
        return [{ id: item.id, parentId: item.parentId, peerId: next?.id ?? prior?.id, after: !next && !!prior }];
      });
    });
    if (folders) {
      if (after) nodes = [...nodes].reverse();
      const names = new Map<string, ZoneNameUndo>();
      for (const { id } of nodes) {
        const result = await write<ZoneNameUndo | undefined>('zoneMoveContainer', { id, parentId, peerId, after });
        if (result?.beforeTitle && result.afterTitle) names.set(id, result);
      }
      options.recordUndo?.({
        run: async applied => {
          for (const item of [...previous].reverse()) {
            const nameUndo = names.get(item.id);
            await write('zoneMoveContainer', nameUndo ? { ...item, nameUndo } : item);
          }
          applied();
          await options.changed(previous[0]?.id);
        },
      });
    } else if (parentId && nodes.every(node => node.kind !== 'folder')) {
      await write('zoneMoveCards', { cardIds: nodes.map(node => node.id), containerId: parentId, peerId, after });
      options.recordUndo?.({
        run: async applied => {
          for (const item of [...previous].reverse())
            await write('zoneMoveCards', {
              cardIds: [item.id],
              containerId: item.parentId ?? pinnedRootId,
              peerId: review ? undefined : item.peerId,
              after: item.after,
            });
          applied();
          await options.changed(previous[0]?.id);
        },
      });
    } else return;
    await options.changed(nodes[0]?.id);
  };

  const create = (label: string, parentId: string | null) =>
    run(async () => {
      const title = await options.ask(t(label), '');
      if (!title) return;
      const id = await write<string>('zoneCreateContainer', { title, parentId });
      options.recordUndo?.({
        run: async applied => {
          await write('zoneRemoveContainer', { id, onlyIfEmpty: true });
          applied();
          await options.changed();
        },
      });
      await options.changed(id);
    });
  const rename = (node: TreeNode) =>
    run(async () => {
      if (node.kind !== 'folder' || node.id === pinnedRootId) return;
      const previousTitle = node.title;
      const title = await options.ask(t('重命名'), previousTitle);
      if (!title || title === previousTitle) return;
      await write('zoneRenameContainer', { id: node.id, title });
      options.recordUndo?.({
        run: async applied => {
          await write('zoneRenameContainer', { id: node.id, title: previousTitle });
          applied();
          await options.changed(node.id);
        },
      });
      await options.changed(node.id);
    });
  const remove = (node: TreeNode, single: boolean) =>
    run(async () => {
      if (options.confirmDelete?.() ?? true) {
        const label = single ? '取消分类' : '取消所有分类';
        const confirmed = await options.ask(
          t(label),
          '',
          single
            ? t('取消「{0}」分类，将直属子分类上提一级，本级卡片移至默认容器？', node.title)
            : t('取消「{0}」及其所有子分类，将所有卡片移至默认容器？', node.title),
          options.disableConfirmDelete ? { onDontAsk: options.disableConfirmDelete } : undefined,
        );
        if (!confirmed) return;
      }
      const snapshot = await write<ZoneContainerRemoval>('zoneRemoveContainer', { id: node.id, single });
      options.recordUndo?.({
        run: async applied => {
          await write('zoneRestoreContainer', { snapshot });
          applied();
          await options.changed(node.id);
        },
      });
      await options.changed();
    });
  const choose = (nodes: TreeNode[]) =>
    run(async () => {
      const folders = await write<TreeNode[]>('zoneContainers', {});
      const excluded = new Set(nodes.filter(node => node.kind === 'folder').map(node => node.id));
      const byId = new Map(folders.map(folder => [folder.id, folder]));
      for (const folder of folders) {
        let parent = folder.parentId;
        while (parent) {
          if (excluded.has(parent)) {
            excluded.add(folder.id);
            break;
          }
          parent = byId.get(parent)?.parentId ?? null;
        }
      }
      await options.pick(
        folders,
        excluded,
        nodes.every(node => node.kind === 'folder'),
        id => move(nodes, id),
      );
    });

  return {
    title: review ? t('复习树') : t('体系树'),
    pinnedRootId,
    countsMode: review ? ('fsrs' as const) : ('none' as const),
    request: <T>(
      action: string,
      payload?: { parentId?: string | null; cursor?: unknown; limit?: number; id?: string },
    ) => {
      const route = treeActions[action];
      if (!route) throw Error(action);
      const { parentId, cursor, limit, id } = payload ?? {};
      if (review && action === 'children' && parentId && cursor && limit === 250)
        return write<T>(route, { parentId, cursor, limit: 2048, reviewTreeContinuation: true });
      return write<T>(route, { parentId, cursor, limit, id });
    },
    search: (query: string) => options.request<TreeNode[]>('search', { query, kind: review ? 'cloze' : 'material' }),
    counts: async (): Promise<Record<string, FolderCounts & { total?: number }>> => {
      if (review) return options.request('reviewDeckCounts');
      return {};
    },
    rename,
    move,
    moveAsParent: (nodes: TreeNode[], target: TreeNode) => move(nodes, target.id),
    context: (node: TreeNode | null, nodes: TreeNode[], event: MouseEvent) => {
      const createCardItems = (id: string): ZoneMenuItem[] =>
        options.createCard ? [[review ? '新建检测卡' : '新建提取卡片', () => void options.createCard!(id)]] : [];
      if (!node) {
        showZoneMenu(event, options.positionMenu, [
          ...createCardItems(pinnedRootId),
          [review ? '新建牌组' : '新建体系文件夹', () => create(review ? '新建牌组' : '新建体系文件夹', null)],
        ]);
        return;
      }
      const items: ZoneMenuItem[] = [];
      if (node.kind === 'folder') {
        const label = review ? '新建子牌组' : '新建子文件夹';
        items.push(...createCardItems(node.id), [label, () => create(label, node.id)]);
        if (node.id !== pinnedRootId) items.push(['重命名', () => rename(node)]);
        if (options.startTriage) items.push(['遍历整理', () => run(() => options.startTriage!(node))]);
        if (review && options.openDeckStatistics)
          items.push(['牌组统计', () => void options.openDeckStatistics!(node)]);
        if (review) items.push(['牌组设置', () => void options.openDeckSettings(node)]);
      } else if (nodes.length === 1) {
        if (options.renameCard) items.push(['修改显示名', () => void options.renameCard!(node)]);
        items.push(['卡片信息', () => void options.openCardInfo(node.id)]);

        const focusItems: Array<[string, () => void, boolean?]> = [];
        if (options.focusTodoCard) focusItems.push(['在待办区聚焦', () => void options.focusTodoCard!(node.id)]);
        if (focusItems.length) items.push(['聚焦…', focusItems]);
      }
      if (nodes.length && nodes.every(item => item.kind === node.kind && item.id !== pinnedRootId))
        items.push(['移至…', () => choose(nodes)]);
      if (node.kind === 'folder' && node.id !== pinnedRootId)
        items.push(['取消分类', () => remove(node, true), true], ['取消所有分类', () => remove(node, false), true]);
      else if (node.kind !== 'folder' && nodes.length === 1 && options.removeCard)
        items.push(['删除卡片', () => void options.removeCard!(node), true]);
      showZoneMenu(event, options.positionMenu, items);
    },
  };
}
