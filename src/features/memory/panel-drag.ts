/** 记忆树面板的指针拖拽、选区拖放与目录跨树落点控制器。 */
import { t } from '../../core/i18n';
import type { MemoryBranch, MemoryTreeRowItem, RelationRole } from '../../core/model';
import type { TreeSelection } from '../../ui/trees';

export interface MemoryPanelActions {
  open(id: string): void;
  relate(
    ids: string[],
    targetId: string,
    zone: RelationRole,
    branch: MemoryBranch,
    parentId?: string,
    add?: boolean,
  ): Promise<boolean>;
  context(item: MemoryTreeRowItem, selected: MemoryTreeRowItem[], event: MouseEvent): void;
  error(message: string): void;
}
export const memoryBranches: readonly MemoryBranch[] = ['prerequisite', 'related', 'memory'];
export const memoryRoles: readonly RelationRole[] = ['parent', 'sibling', 'child'];
export type MemoryGroupRole = RelationRole | 'related';
export type MemoryEntry = { key: string; children: MemoryEntry[] } & (
  | { item: MemoryTreeRowItem; branch: MemoryBranch }
  | { label: string; branch: MemoryBranch; group?: MemoryGroupRole }
);

export type MemoryDropTarget = {
  row: HTMLElement;
  target: string;
  zone: RelationRole;
  branch: MemoryBranch;
  parentId?: string;
};

export interface MemoryDragHost {
  readonly tree: HTMLUListElement;
  readonly listViewport: HTMLElement;
  readonly selection: TreeSelection;
  readonly collapsed: Set<string>;
  getCardId(): string | null;
  renderTree(): void;
  relate(
    ids: string[],
    targetId: string,
    zone: RelationRole,
    branch: MemoryBranch,
    parentId?: string,
    add?: boolean,
  ): Promise<boolean>;
  error(message: string): void;
}

export class MemoryPanelDragController {
  private pointer: { id: string; key: string; x: number; y: number; dragging: boolean } | null = null;
  private draggingKeys: string[] = [];
  private dropIndicator: HTMLElement | null = null;
  private suppressClick = false;

  constructor(private readonly host: MemoryDragHost) {}

  startPointer(id: string, key: string, x: number, y: number): void {
    this.suppressClick = false;
    this.pointer = { id, key, x, y, dragging: false };
  }

  resetSuppressClick(): void {
    this.suppressClick = false;
  }

  consumeSuppressClick(): boolean {
    if (!this.suppressClick) return false;
    this.suppressClick = false;
    return true;
  }

  previewDirectoryDrop(drag: { ids: string[]; x: number; y: number } | null): void {
    const drop = drag && this.directoryDropAt(drag.x, drag.y);
    this.paintDrop(drop && drag.ids.some(id => id !== drop.target) ? drop : null);
  }

  private textSelectionRowAt(
    x: number,
    y: number,
    onlyRelated = false,
  ): { row: HTMLElement; targetId: string; branch: MemoryBranch; role: RelationRole } | null {
    if (!this.host.getCardId()) return null;
    const row = document.elementFromPoint(x, y)?.closest<HTMLElement>('.tree-row[data-card-id]');
    if (!row || !this.host.tree.contains(row)) return null;
    if (row.dataset.role === 'current') return null;
    const targetId = row.dataset.cardId;
    if (!targetId) return null;
    const branch = (row.dataset.branch ?? 'memory') as MemoryBranch;
    if (onlyRelated && branch !== 'related') return null;
    const rawRole = row.dataset.role;
    const role: RelationRole = rawRole === 'parent' || rawRole === 'sibling' || rawRole === 'child' ? rawRole : 'child';
    return { row, targetId, branch, role };
  }

  previewTextSelectionDrop(point: { x: number; y: number } | null, onlyRelated = false): boolean {
    if (!point) {
      this.clearDrop();
      return false;
    }
    const hit = this.textSelectionRowAt(point.x, point.y, onlyRelated);
    this.clearDrop();
    if (!hit) return false;
    this.dropIndicator = hit.row;
    hit.row.classList.add('is-drop-target');
    return true;
  }

  dropTextSelectionAt(
    x: number,
    y: number,
    onlyRelated = false,
  ): { targetId: string; branch: MemoryBranch; role: RelationRole } | null {
    const hit = this.textSelectionRowAt(x, y, onlyRelated);
    this.clearDrop();
    return hit ? { targetId: hit.targetId, branch: hit.branch, role: hit.role } : null;
  }

  dropFromDirectory(ids: string[], x: number, y: number): boolean {
    const drop = this.directoryDropAt(x, y);
    if (!drop) return false;
    const { target, zone, branch, parentId, row } = drop;
    const cards = ids.filter(id => id !== target);
    if (!cards.length) {
      this.host.error(t('请从待办树拖入另一张卡片。'));
      return true;
    }
    const group = row.dataset.group;
    void this.host.relate(cards, target, zone, branch, parentId, !!group).then(applied => {
      if (!applied || !group || this.host.getCardId() !== target) return;
      if (this.host.collapsed.delete(branch + ':' + group)) this.host.renderTree();
      const added = cards
        .map(id =>
          this.host.tree.querySelector<HTMLElement>(
            `.tree-row[data-branch="${branch}"][data-role="${zone}"][data-card-id="${CSS.escape(id)}"]`,
          ),
        )
        .find(Boolean);
      added?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
    return true;
  }

  private directoryDropAt(x: number, y: number): MemoryDropTarget | null {
    const cardId = this.host.getCardId();
    if (!cardId) return null;
    const element = document.elementFromPoint(x, y);
    if (!this.host.listViewport.contains(element)) return null;
    const row = element?.closest<HTMLElement>('.tree-row');
    return row
      ? this.dropAt(row, y)
      : ({ row: this.host.listViewport, target: cardId, zone: 'sibling', branch: 'memory' } as const);
  }

  dragMove(event: PointerEvent): void {
    const pointer = this.pointer;
    if (!pointer) return;
    if (!pointer.dragging) {
      if (Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) < 4) return;
      pointer.dragging = true;
      const picked = this.host.selection.includes(pointer.key)
        ? [...this.host.tree.querySelectorAll<HTMLElement>('[data-selection-key]')]
            .filter(row => this.host.selection.includes(row.dataset.selectionKey!))
            .map(row => row.dataset.cardId!)
        : [pointer.id];
      this.draggingKeys = [...new Set(picked.filter(Boolean))];
    }
    event.preventDefault();
    this.paintDrop(this.dropAtPointer(event));
  }

  private dropAtPointer(event: PointerEvent): MemoryDropTarget | null {
    const row = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('.tree-row');
    return row ? this.dropAt(row, event.clientY) : null;
  }

  private dropAt(row: HTMLElement, y: number): MemoryDropTarget | null {
    if (!this.host.tree.contains(row)) return null;
    const target = row.dataset.cardId ?? this.host.getCardId();
    const branch = (row.dataset.branch ?? 'memory') as MemoryBranch;
    if (!target || this.draggingKeys.includes(target)) return null;
    if (!row.dataset.cardId) {
      const zone = row.dataset.group;
      if (
        (zone !== 'parent' && zone !== 'sibling' && zone !== 'child') ||
        (branch === 'prerequisite' && zone === 'sibling')
      )
        return null;
      return { row, target, zone, branch };
    }
    const bounds = row.getBoundingClientRect();
    const offset = bounds.height ? (y - bounds.top) / bounds.height : 0.5;
    const zone: RelationRole = offset < 0.25 ? 'parent' : offset > 0.75 ? 'child' : 'sibling';
    if (branch === 'prerequisite' && zone === 'sibling') return null;
    const parentId = zone === 'sibling' ? row.dataset.memoryParentId : undefined;
    return { row, target, zone, branch, parentId };
  }

  private paintDrop(drop: MemoryDropTarget | null): void {
    this.clearDrop();
    if (!drop) return;
    this.dropIndicator = drop.row;
    const marker = drop.row.dataset.cardId
      ? drop.zone === 'parent'
        ? 'is-before-drop-target'
        : drop.zone === 'child'
          ? 'is-list-drop-target'
          : 'is-drop-target'
      : 'is-drop-target';
    drop.row.classList.add(marker);
  }

  private clearDrop(): void {
    this.dropIndicator?.classList.remove('is-drop-target', 'is-before-drop-target', 'is-list-drop-target');
    this.dropIndicator = null;
  }

  dragEnd(event: PointerEvent): void {
    const pointer = this.pointer;
    this.pointer = null;
    this.clearDrop();
    if (!pointer?.dragging) {
      this.draggingKeys = [];
      return;
    }
    this.suppressClick = true;
    const ids = this.draggingKeys;
    this.draggingKeys = [];
    const drop = this.dropAtPointer(event);
    if (!drop || ids.includes(drop.target)) return;
    void this.host.relate(ids, drop.target, drop.zone, drop.branch, drop.parentId);
  }

  dragCancel(): void {
    this.pointer = null;
    this.draggingKeys = [];
    this.clearDrop();
  }
}
