import { t } from '../core/i18n';
import { arrangeContextMenu } from './context-menu-settings';
import { applyMenuTone, markMenuTones, positionMenu } from './context-menu';
import { folderPaths, type FolderNode } from './folder-paths';
import type { Material, StudySnapshot, TreeNode } from '../core/model';
import type { UndoEntry } from './undo-stack';

export type MovePickerDeps = {
  request: <T = any>(action: string, payload?: unknown) => Promise<T>;
  enqueue: (action: () => Promise<void>) => Promise<void>;
  save: () => Promise<void>;
  message: (text: string) => void;
  ask: (heading: string, initial: string, description?: string) => Promise<string | null>;
  tree: { selectedForMove(node: TreeNode): TreeNode[]; refresh(ids: Array<string | null>): Promise<void> };
  moveNode(node: TreeNode, parentId: string | null): Promise<void>;
  moveGroup(ids: string[], parentId: string | null, peerId?: string, includeFolders?: boolean): Promise<void>;
  recordUndo: (entry: UndoEntry) => void;
  recordCreation(node: TreeNode): void;
  refreshAnchors: () => Promise<void>;
  refreshRelations: () => Promise<void>;
  refreshCounts: () => Promise<void>;
  forgetDraft: (id: string) => void;
  currentCardId: () => string | null;
  session: { study: StudySnapshot | null };
  emptyWorkspace: (text: string) => void;
  browser: { visible: boolean; refresh(): void };
  confirmDelete: () => boolean;
};

export async function openMovePicker(deps: MovePickerDeps, node: TreeNode): Promise<void> {
  const selected = deps.tree.selectedForMove(node);
  return chooseMoveFolder(deps, parentId => selected.length > 1
    ? deps.moveGroup(selected.map(item => item.id), parentId, undefined, true)
    : deps.moveNode(node, parentId));
}

export async function chooseMoveFolder(deps: MovePickerDeps, move: (parentId: string) => Promise<void>): Promise<void> {
  document.getElementById('move-picker')?.remove();
  const raw = await deps.request<Array<FolderNode>>('folders');
  const folders = folderPaths(raw);
  const overlay = document.createElement('div');
  overlay.id = 'move-picker';
  const box = document.createElement('div');
  box.className = 'move-box';
  const input = document.createElement('input');
  input.type = 'search';
  input.placeholder = t('输入文件夹名称…');
  input.className = 'move-input';
  const list = document.createElement('div');
  list.className = 'move-list';
  const footer = document.createElement('p');
  footer.className = 'move-footer';
  footer.textContent = t('↑↓ 选择 · Enter 移动 · Shift+Enter 新建文件夹并移入 · Esc 取消');
  box.append(input, list, footer);
  overlay.append(box);
  document.body.append(overlay);
  let cursor = 0;
  const render = (keyword: string) => {
    list.replaceChildren();
    const segments = keyword.split('/').map(part => part.trim().toLowerCase()).filter(Boolean);
    const matches = folders.filter(folder => {
      if (!segments.length) return true;
      const parts = folder.path.toLowerCase().split('/');
      let index = 0;
      for (const segment of segments) {
        let found = -1;
        for (let at = index; at < parts.length; at += 1) {
          if (parts[at]!.startsWith(segment)) {
            found = at;
            break;
          }
        }
        if (found < 0) return false;
        index = found + 1;
      }
      return true;
    });
    cursor = Math.max(0, Math.min(cursor, matches.length - 1));
    matches.forEach((folder, index) => {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'move-row' + (index === cursor ? ' is-active' : '');
      row.textContent = folder.path;
      row.onclick = () => void commit(folder.id);
      list.append(row);
    });
    if (!matches.length) {
      const empty = document.createElement('p');
      empty.className = 'preference-hint';
      empty.textContent = t('没有匹配的文件夹（Shift+Enter 新建）');
      list.append(empty);
    }
    list.dataset.count = String(matches.length);
  };
  const commit = (parentId: string) => {
    overlay.remove();
    return deps.enqueue(() => move(parentId));
  };
  input.oninput = () => {
    cursor = 0;
    render(input.value.trim());
  };
  input.onkeydown = event => {
    const rows = list.querySelectorAll<HTMLButtonElement>('.move-row');
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      cursor = Math.min(rows.length - 1, cursor + 1);
      render(input.value.trim());
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      cursor = Math.max(0, cursor - 1);
      render(input.value.trim());
    } else if (event.key === 'Escape') {
      event.preventDefault();
      overlay.remove();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (event.shiftKey) {
        void deps.enqueue(async () => {
          const name = input.value.trim() || t('新建文件夹');
          await deps.save();
          const { node: created } = await deps.request<{ node: Material }>('create', { kind: 'folder', parentId: null, title: name });
          deps.recordCreation(created);
          overlay.remove();
          await move(created.id);
        });
        return;
      }
      const row = rows[cursor];
      if (row) {
        const match = folders.find(folder => folder.path === row.textContent);
        if (match) void commit(match.id);
      }
    }
  };
  overlay.addEventListener('pointerdown', event => {
    if (event.target === overlay) overlay.remove();
  });
  render('');
  input.focus();
}

export async function removeMany(deps: MovePickerDeps, nodes: TreeNode[]): Promise<void> {
  const targets = nodes.filter(node => node.id);
  if (!targets.length) return;
  if (deps.confirmDelete()) {
    const confirmed = await deps.ask(t('删除全部卡片'), '', t('删除选中的 {0} 项？可撤销（Ctrl+Z）或到垃圾桶恢复。', targets.length));
    if (!confirmed) return;
  }
  await deps.enqueue(async () => {
    await deps.save();
    const ids = targets.map(node => node.id);
    const parents = new Set<string | null>([null]);
    for (const node of targets) parents.add(node.parentId);
    for (const node of targets) {
      const result = await deps.request<{ destinationId: string | null }>('remove', { id: node.id, mode: 'branch' });
      parents.add(result.destinationId);
      deps.forgetDraft(node.id);
    }
    deps.recordUndo({
      run: async applied => {
        await deps.save();
        for (const id of ids) await deps.request<{ parentId: string | null; title: string } | null>('trashRestore', { id }).catch(() => null);
        applied();
        await deps.refreshAnchors();
        await deps.tree.refresh([...parents]);
        await deps.refreshRelations();
        await deps.refreshCounts();
        if (deps.browser.visible) void deps.browser.refresh();
        deps.message(t('已撤销删除：{0} 项', ids.length));
      },
    });
    const currentGone = !!deps.currentCardId() && ids.includes(deps.currentCardId()!);
    if (!deps.session.study && currentGone) deps.emptyWorkspace(t('从目录树中选择卡片。'));
    await deps.refreshAnchors();
    await deps.tree.refresh([...parents]);
    await deps.refreshCounts();
    await deps.refreshRelations();
    if (deps.browser.visible) void deps.browser.refresh();
    deps.message(t('已删除 {0} 项，可用 Ctrl+Z 撤销。', ids.length));
  });
}

export function openSelectionMenu(deps: MovePickerDeps, nodes: TreeNode[], event: MouseEvent): void {
  const menu = document.getElementById('context-menu') as HTMLElement;
  menu.replaceChildren();
  const item = (label: string, run: () => void, danger = false) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.action = label;
    button.setAttribute('role', 'menuitem');
    button.textContent = t(label);
    if (danger) button.className = 'danger';
    applyMenuTone(button, label);
    button.onclick = () => {
      menu.hidden = true;
      run();
    };
    menu.append(button);
    return button;
  };
  const title = document.createElement('div');
  title.className = 'context-menu-title';
  title.textContent = t('已选 {0} 项', nodes.length);
  menu.append(title);
  item('移至…', () => void openMovePicker(deps, nodes[0]!));
  item('删除所有卡片', () => void removeMany(deps, nodes), true);
  if (arrangeContextMenu(menu, 'selection')) {
    markMenuTones(menu);
    positionMenu(menu, event);
  } else menu.hidden = true;
}
