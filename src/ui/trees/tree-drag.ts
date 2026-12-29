/** 目录树指针拖拽状态、落点计算与跨树拖放分发。 */
import type { TreeNode } from '../../core/model';
import type { DirectoryTreeOptions, TreeActions } from './tree';

export interface TreeDragHost {
  readonly host: HTMLElement;
  readonly layer: HTMLElement;
  readonly rowHeight: number;
  readonly nodes: Map<string, TreeNode>;
  readonly flattened: Array<{
    node: TreeNode | null;
    parentId: string | null;
    depth: number;
    last: boolean;
    ancestors: boolean[];
    more?: boolean;
  }>;
  readonly actions: TreeActions;
  readonly options: DirectoryTreeOptions;
  selectedForMove(node: TreeNode): TreeNode[];
}

export class TreeDragController {
  private dragged: TreeNode[] = [];
  private pointer: { x: number; y: number; node: TreeNode; dragging: boolean; pointerId: number } | null = null;
  private outsideIds: string[] = [];
  constructor(private readonly tree: TreeDragHost) {}

  bindDragSource(row: HTMLElement, node: TreeNode): void {
    row.addEventListener('pointerdown', event => {
      if (event.button !== 0 || event.isPrimary === false) return;

      if ((event.target as HTMLElement).closest('.tree-toggle')) return;
      this.pointer = { x: event.clientX, y: event.clientY, node, dragging: false, pointerId: event.pointerId };
    });
  }

  dragMove(event: PointerEvent): void {
    const pointer = this.pointer;
    if (!pointer || event.pointerId !== pointer.pointerId) return;
    if (!pointer.dragging) {
      if (Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) < 4) return;
      pointer.dragging = true;
      this.dragged = this.tree.selectedForMove(pointer.node);
      if (this.tree.actions.dropOutside) this.outsideIds = this.cardsForOutsideDrop();
      document.body.classList.add('is-dragging-tree');
    }
    event.preventDefault();
    this.paintDropTarget(event.clientX, event.clientY);
    if (this.outsideIds.length)
      this.tree.actions.previewOutside?.({ ids: this.outsideIds, x: event.clientX, y: event.clientY });
  }

  dragEnd(event: PointerEvent): void {
    const pointer = this.pointer;
    if (!pointer || event.pointerId !== pointer.pointerId) return;
    this.pointer = null;
    this.clearDropPaint();
    document.body.classList.remove('is-dragging-tree');
    if (!pointer?.dragging) return;
    const drop = this.dropAt(event.clientX, event.clientY);
    const nodes = this.dragged;
    const cards = this.outsideIds;
    this.dragged = [];
    this.outsideIds = [];
    if (cards.length) this.tree.actions.previewOutside?.(null);
    if (!drop || !nodes.length) {
      if (cards.length) this.tree.actions.dropOutside?.(cards, event.clientX, event.clientY);
      return;
    }
    if (drop.zone === 'parent' && drop.target) this.tree.actions.moveAsParent(nodes, drop.target);
    else this.tree.actions.move(nodes, drop.parentId, drop.peerId, drop.allowCardParent, drop.after);
  }

  dragCancel(pointerId?: number): void {
    if (pointerId !== undefined && this.pointer && this.pointer.pointerId !== pointerId) return;
    this.pointer = null;
    this.dragged = [];
    if (this.outsideIds.length) this.tree.actions.previewOutside?.(null);
    this.outsideIds = [];
    this.clearDropPaint();
    document.body.classList.remove('is-dragging-tree');
  }

  cardsForOutsideDrop(): string[] {
    const dragged = new Set(this.dragged.map(node => node.id));
    const parentOf = new Map(
      this.tree.flattened.flatMap(({ node }) => (node ? [[node.id, node.parentId] as const] : [])),
    );
    const underDragged = (node: TreeNode) => {
      let parent = node.parentId;
      for (let guard = 0; parent && guard < 64; guard++) {
        if (dragged.has(parent)) return true;
        parent = parentOf.get(parent) ?? null;
      }
      return false;
    };
    return this.dragged.filter(node => node.kind !== 'folder' && !underDragged(node)).map(node => node.id);
  }

  dropTargetAt(
    x: number,
    y: number,
  ): {
    zone: 'parent' | 'sibling' | 'child';
    target: TreeNode;
    parentId: string | null;
    peerId?: string;
    after: boolean;
    allowCardParent: boolean;
    row?: HTMLElement;
  } | null {
    const element = document.elementFromPoint(x, y) as HTMLElement | null;
    const row = element?.closest('.tree-row') as HTMLElement | null;
    if (!row || !row.dataset.id || !this.tree.host.contains(row)) return null;
    const target = this.tree.nodes.get(row.dataset.id);
    if (!target) return null;
    if (!this.dragged.length || this.dragged.some(node => node.id === target.id)) return null;

    if (this.isDraggedBranch(target)) return null;
    const folder = target.kind === 'folder';
    const bounds = row.getBoundingClientRect();
    const offset = bounds.height ? (y - bounds.top) / bounds.height : 0.5;
    if (this.tree.options.allowCardNesting === false) {
      if (this.dragged.some(node => node.id === this.tree.options.pinnedRootId)) return null;
      const containers = this.dragged.filter(node => node.kind === 'folder').length;
      if (containers && containers !== this.dragged.length) return null;
      if (!folder)
        return containers
          ? null
          : {
              zone: 'sibling',
              target,
              parentId: target.parentId,
              peerId: target.id,
              after: offset >= 0.5,
              allowCardParent: false,
              row,
            };
      if (!containers || offset > 0.75)
        return { zone: 'child', target, parentId: target.id, after: false, allowCardParent: false, row };
      return {
        zone: 'sibling',
        target,
        parentId: target.parentId,
        peerId: target.id,
        after: target.id === this.tree.options.pinnedRootId || offset >= 0.5,
        allowCardParent: false,
        row,
      };
    }
    let zone: 'parent' | 'sibling' | 'child' = offset < 0.25 ? 'parent' : offset > 0.75 ? 'child' : 'sibling';

    if (zone === 'parent' && (this.dragged.length !== 1 || (folder && this.dragged[0].kind !== 'folder')))
      zone = 'sibling';
    if (zone === 'sibling') {
      const parent = target.parentId ? this.tree.nodes.get(target.parentId) : null;
      const allowCardParent = this.dragged.every(node => node.kind !== 'folder');
      if (parent && parent.kind !== 'folder' && !allowCardParent) return null;
      const peerId = target.id;
      return { zone, target, parentId: target.parentId, peerId, after: false, allowCardParent, row };
    }
    if (zone === 'child') {
      if (!folder && this.dragged.some(node => node.kind === 'folder')) return null;
      return { zone, target, parentId: target.id, after: false, allowCardParent: !folder, row };
    }
    return { zone, target, parentId: target.parentId, peerId: target.id, after: false, allowCardParent: false, row };
  }

  isDraggedBranch(target: TreeNode): boolean {
    const ids = new Set(this.dragged.map(node => node.id));
    let cursor: TreeNode | undefined = target;
    while (cursor) {
      if (ids.has(cursor.id)) return true;
      const parentId: string | null = this.tree.options.parentFor
        ? this.tree.options.parentFor(cursor)
        : cursor.parentId;
      cursor = parentId ? this.tree.nodes.get(parentId) : undefined;
    }
    return false;
  }

  paintDropTarget(x: number, y: number): void {
    this.clearDropPaint();
    const drop = this.dropTargetAt(x, y);
    if (!drop) {
      if (this.canDropAtRoot(x, y)) this.tree.host.classList.add('drop-root');
      return;
    }
    const row = drop.row;
    if (!row) return;
    row.classList.add(
      drop.zone === 'parent'
        ? 'is-before-drop-target'
        : drop.zone === 'child'
          ? 'is-list-drop-target'
          : 'is-drop-target',
    );
  }

  dropAt(
    x: number,
    y: number,
  ): {
    zone: 'parent' | 'sibling' | 'child';
    target?: TreeNode;
    parentId: string | null;
    peerId?: string;
    after: boolean;
    allowCardParent: boolean;
  } | null {
    const drop = this.dropTargetAt(x, y);
    if (drop) return drop;
    if (this.canDropAtRoot(x, y)) return { zone: 'sibling', parentId: null, after: false, allowCardParent: false };
    return null;
  }

  canDropAtRoot(x: number, y: number): boolean {
    if (!this.dragged.length || !this.dragged.every(node => node.kind === 'folder') || !this.overHost(x, y))
      return false;
    if (this.tree.options.allowCardNesting !== false) return true;
    const row = document.elementFromPoint(x, y)?.closest('.tree-row[data-id]');
    return (
      !this.dragged.some(node => node.id === this.tree.options.pinnedRootId) && !(row && this.tree.host.contains(row))
    );
  }

  overHost(x: number, y: number): boolean {
    const bounds = this.tree.host.getBoundingClientRect();
    return x >= bounds.left && x <= bounds.right && y >= bounds.top && y <= bounds.bottom;
  }

  clearDropPaint(): void {
    this.tree.host.classList.remove('drop-root');
    for (const row of Array.from(
      this.tree.layer.querySelectorAll<HTMLElement>('.is-drop-target,.is-before-drop-target,.is-list-drop-target'),
    ))
      row.classList.remove('is-drop-target', 'is-before-drop-target', 'is-list-drop-target');
  }
}
