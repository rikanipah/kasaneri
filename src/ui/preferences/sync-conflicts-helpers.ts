/** 同步冲突弹窗的数据类型与差异展示辅助组件。 */
import { t } from '../../core/i18n';
import type {
  SyncConflictItem,
  SyncStructureConflict,
  SyncStructureNodeRef,
  SyncStructureResolutionInput,
} from '../../core/model';
import { setIcon } from '../primitives';

export type ConflictGroup = { nodeId: string; title: string; items: SyncConflictItem[] };

export type Result = { status: string; reason?: string };
export type ConflictHandlers = {
  chooseContent: (item: Extract<SyncConflictItem, { kind: 'content' }>, selected: string) => Promise<Result>;
  discard: (nodeId: string, heads?: string[]) => Promise<Result>;
  resolveStructure: (input: SyncStructureResolutionInput) => Promise<Result>;

  reload: () => Promise<ConflictGroup[]>;
  refresh: () => Promise<void>;
};

export const pendingReason = (reason?: string) =>
  reason === 'children'
    ? t('这张卡片还有子卡片，先处理子卡片，或用正常删除流程。')
    : reason === 'history'
      ? t('卡片版本还没收齐，再同步一次后再试。')
      : reason === 'editing'
        ? t('卡片正在编辑，请先保存并关闭编辑窗口。')
        : reason === 'attachment'
          ? t('缺附件，等对端把附件传完会自动写回')
          : reason === 'parent'
            ? t('上级卡片还没同步过来')
            : reason === 'source'
              ? t('来源卡片还没同步过来')
              : t('卡片还不能写回：{0}', reason || t('未知原因'));

export type StructureTreeRow = {
  node: SyncStructureNodeRef;
  depth: number;
  ancestors: boolean[];
  last: boolean;
  conflict?: boolean;
  tag?: string;
};

export function renderStructureTree(rows: readonly StructureTreeRow[]): HTMLElement {
  const tree = document.createElement('div');
  tree.className = 'sync-structure-tree';
  rows.forEach((item, index) => {
    const row = document.createElement('div');
    row.className = 'sync-structure-row' + (item.conflict ? ' is-conflict' : '');
    if (item.node.kind) row.dataset.kind = item.node.kind;
    row.style.paddingLeft = item.depth * 20 + 8 + 'px';
    if (item.depth) {
      item.ancestors.forEach((last, depth) => {
        if (last || depth === 0) return;
        const guide = document.createElement('span');
        guide.className = 'tree-rail';
        guide.style.left = (depth - 1) * 20 + 16 + 'px';
        row.append(guide);
      });
      const elbow = document.createElement('span');
      elbow.className = 'tree-elbow' + (item.last ? ' is-last' : '');
      elbow.style.left = (item.depth - 1) * 20 + 16 + 'px';
      row.append(elbow);
    }
    const next = rows[index + 1];
    if (next && next.depth > item.depth) {
      const stem = document.createElement('span');
      stem.className = 'sync-structure-stem';
      stem.style.left = item.depth * 20 + 16 + 'px';
      row.append(stem);
    }
    const badge = document.createElement('span');
    const kind = item.node.kind ?? 'topic';
    badge.className = 'tree-type tree-type-' + kind;
    if (kind === 'folder') setIcon(badge, 'folder');
    else badge.textContent = kind === 'cloze' ? 'L' : 'T';
    badge.setAttribute('aria-hidden', 'true');
    const title = document.createElement('span');
    title.className = 'sync-structure-title';
    title.textContent = item.node.title || item.node.id;
    row.append(badge, title);
    if (item.tag) {
      const tag = document.createElement('span');
      tag.className = 'sync-structure-tag';
      tag.textContent = item.tag;
      row.append(tag);
    }
    tree.append(row);
  });
  return tree;
}

export function chainRows(ancestors: readonly SyncStructureNodeRef[]): StructureTreeRow[] {
  return ancestors.map((node, depth) => ({
    node,
    depth,
    ancestors: Array(depth).fill(true),
    last: true,
  }));
}

export function renderStructureCompare(
  item: SyncStructureConflict,
  allowPromote = true,
  actions?: { local?: HTMLElement[]; incoming?: HTMLElement[] },
): HTMLElement {
  const compare = document.createElement('div');
  compare.className = 'sync-structure-compare';

  const localPane = document.createElement('div');
  localPane.className = 'sync-structure-pane is-local';
  localPane.dataset.side = 'local';
  const localTitle = document.createElement('h4');
  localTitle.textContent = t('本机结构');
  const preview = item.preview;
  if (preview) {
    if (preview.local.node) {
      const rows: StructureTreeRow[] = chainRows(preview.local.ancestors);
      const baseDepth = preview.local.ancestors.length;
      rows.push({
        node: preview.local.node,
        depth: baseDepth,
        ancestors: Array(baseDepth).fill(true),
        last: true,
        conflict: true,
        tag: item.reason === 'children' ? t('待删除父卡') : t('本机卡片'),
      });
      preview.local.children.forEach((child, childIndex) => {
        rows.push({
          node: child,
          depth: baseDepth + 1,
          ancestors: Array(baseDepth + 1).fill(true),
          last: childIndex === preview.local.children.length - 1,
        });
      });
      localPane.append(localTitle, renderStructureTree(rows));
    } else {
      const empty = document.createElement('p');
      empty.className = 'sync-structure-note';
      empty.textContent = t('本机无此卡片');
      localPane.append(localTitle, empty);
    }
  } else {
    const rows: StructureTreeRow[] = [
      {
        node: { id: item.nodeId, title: item.title || item.nodeId },
        depth: 0,
        ancestors: [],
        last: true,
        conflict: true,
        tag: item.reason === 'children' ? t('待删除父卡') : t('本机卡片'),
      },
    ];
    const children = item.blockingCards ?? [];
    children.forEach((child, childIndex) => {
      rows.push({ node: child, depth: 1, ancestors: [true], last: childIndex === children.length - 1 });
    });
    localPane.append(localTitle, renderStructureTree(rows));
  }
  if (actions?.local?.length) {
    const foot = document.createElement('div');
    foot.className = 'sync-compare-pane-foot';
    foot.append(...actions.local);
    localPane.append(foot);
  }

  const incomingPane = document.createElement('div');
  incomingPane.className = 'sync-structure-pane is-incoming';
  incomingPane.dataset.side = 'incoming';
  const incomingTitle = document.createElement('h4');
  incomingTitle.textContent = t('对端结构变更');
  const incomingBlock = document.createElement('div');
  incomingBlock.className = 'sync-structure-block';
  incomingBlock.dataset.role = 'incoming-change';
  if (preview?.incoming.action === 'update' && preview.incoming.node) {
    const ancestors =
      preview.incoming.targetParentId === null
        ? [{ id: 'root', title: t('顶层'), kind: 'folder' as const }]
        : preview.incoming.targetAncestors;
    const rows: StructureTreeRow[] = chainRows(ancestors);
    rows.push({
      node: preview.incoming.node,
      depth: ancestors.length,
      ancestors: Array(ancestors.length).fill(true),
      last: true,
      conflict: true,
      tag: item.reason === 'cycle' ? t('层级成环') : t('对端目标位置'),
    });
    incomingBlock.append(renderStructureTree(rows));
  } else {
    const ancestors = preview?.local.ancestors ?? [];
    const rows: StructureTreeRow[] = chainRows(ancestors);
    const targetRef = preview?.local.node ?? { id: item.nodeId, title: item.title || item.nodeId };
    rows.push({
      node: targetRef,
      depth: ancestors.length,
      ancestors: Array(ancestors.length).fill(true),
      last: true,
      conflict: true,
      tag: t('对端已删除'),
    });
    const children = preview?.local.children ?? item.blockingCards ?? [];
    children.forEach((child, childIndex) => {
      rows.push({
        node: child,
        depth: ancestors.length + 1,
        ancestors: Array(ancestors.length + 1).fill(true),
        last: childIndex === children.length - 1,
        tag: t('子卡待处理'),
      });
    });
    incomingBlock.append(renderStructureTree(rows));
    if (!children.length) {
      const pendingNote = document.createElement('p');
      pendingNote.className = 'sync-structure-note';
      pendingNote.textContent = t('子卡处理尚未写回');
      incomingBlock.append(pendingNote);
    }
  }
  incomingPane.append(incomingTitle, incomingBlock);

  if (allowPromote && item.reason === 'children' && item.canKeepLocal && preview?.promotePreview?.destinations.length) {
    const promote = document.createElement('div');
    promote.className = 'sync-structure-preview';
    promote.dataset.role = 'promote-preview';
    const promoteTitle = document.createElement('div');
    promoteTitle.className = 'sync-structure-preview-title';
    promoteTitle.textContent = t('选择「仅删除父卡并保留子卡」后的预览');
    const rows: StructureTreeRow[] = [];
    for (const group of preview.promotePreview.destinations) {
      const destRef = group.target ?? { id: 'root', title: t('顶层'), kind: 'folder' as const };
      rows.push({ node: destRef, depth: 0, ancestors: [], last: true, tag: t('子卡移至此上级') });
      group.children.forEach((child, childIndex) => {
        rows.push({
          node: child,
          depth: 1,
          ancestors: [true],
          last: childIndex === group.children.length - 1,
        });
      });
    }
    const targetRef = preview.local.node ?? { id: item.nodeId, title: item.title || item.nodeId };
    rows.push({ node: targetRef, depth: 0, ancestors: [], last: true, conflict: true, tag: t('进入垃圾桶') });
    promote.append(promoteTitle, renderStructureTree(rows));
    incomingPane.append(promote);
  }
  if (actions?.incoming?.length) {
    const foot = document.createElement('div');
    foot.className = 'sync-compare-pane-foot';
    foot.append(...actions.incoming);
    incomingPane.append(foot);
  }

  compare.append(localPane, incomingPane);
  return compare;
}
