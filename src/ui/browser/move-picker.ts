import { isProtectedTodoFolder } from '../../core/default-containers';
import { t } from '../../core/i18n';
import { arrangeContextMenu } from '../preferences';
import { applyMenuTone, markMenuTones, positionMenu } from '../primitives';
import { folderPaths, type FolderNode } from '../trees';
import type { Material, TreeNode } from '../../core/model';
import type { UndoEntry } from '../primitives';

/** 「移至…」「多选批量菜单」「批量删除」要调的界面动作。 */
export type MovePickerDeps = {
  services: {
    request: <T = unknown>(action: string, payload?: unknown) => Promise<T>;
    enqueue: (action: () => Promise<void>) => Promise<void>;
    save: () => Promise<void>;
    message: (text: string) => void;
    ask: (heading: string, initial: string, description?: string) => Promise<string | null>;
    evaluateTodo?: (ids: string[]) => void;
  };
  tree: {
    selectedForMove(node: TreeNode): TreeNode[];
    refresh(ids: Array<string | null>): Promise<void>;
    moveNode(node: TreeNode, parentId: string | null): Promise<void>;
    moveGroup(ids: string[], parentId: string | null, peerId?: string, includeFolders?: boolean): Promise<void>;
  };
  state: {
    recordUndo: (entry: UndoEntry) => void;
    recordCreation(node: TreeNode): void;
    forgetDraft: (id: string) => void;
    browser: { visible: boolean; refresh(): void };
    confirmDelete: () => boolean;
  };
  refresh: {
    anchors: () => Promise<void>;
    relations: () => Promise<void>;
    counts: () => Promise<void>;
    afterDirectoryRemoval: (ids: Array<string | null>) => Promise<void>;
  };
};

export async function openMovePicker(deps: MovePickerDeps, node: TreeNode): Promise<void> {
  const selected = deps.tree.selectedForMove(node);
  return chooseMoveFolder(deps, parentId =>
    selected.length > 1
      ? deps.tree.moveGroup(
          selected.map(item => item.id),
          parentId,
          undefined,
          true,
        )
      : deps.tree.moveNode(node, parentId),
  );
}

export async function chooseMoveFolder(
  deps: MovePickerDeps,
  move: (parentId: string) => Promise<void>,
  scoped?: { folders: FolderNode[]; excluded: Set<string>; root: boolean },
): Promise<void> {
  document.getElementById('move-picker')?.remove();

  const raw = scoped?.folders ?? (await deps.services.request<Array<FolderNode>>('folders'));
  const folders = folderPaths(raw).filter(folder => !scoped?.excluded.has(folder.id));
  if (scoped?.root) folders.unshift({ id: '', path: t('顶层') });
  const overlay = document.createElement('div');
  overlay.id = 'move-picker';
  const box = document.createElement('div');
  box.className = 'move-box';
  const input = document.createElement('input');
  input.type = 'search';
  input.placeholder = t('按名称搜索文件夹');
  input.setAttribute('aria-label', t('按名称搜索文件夹'));
  input.className = 'move-input';
  const list = document.createElement('div');
  list.className = 'move-list';
  box.append(input, list);
  if (!scoped) {
    const footer = document.createElement('p');
    footer.className = 'move-footer';
    footer.textContent = t('↑↓ 选择 · Enter 移动 · Shift+Enter 新建文件夹并移入 · Esc 取消');
    box.append(footer);
  }
  overlay.append(box);
  document.body.append(overlay);
  let cursor = 0;
  const render = (keyword: string) => {
    list.replaceChildren();

    const segments = keyword
      .split('/')
      .map(part => part.trim().toLowerCase())
      .filter(Boolean);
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
      row.dataset.id = folder.id;
      row.onclick = () => void commit(folder.id);
      list.append(row);
    });
    if (!matches.length) {
      const empty = document.createElement('p');
      empty.className = 'preference-hint';
      empty.textContent = scoped ? t('没有匹配的容器') : t('没有匹配的文件夹（Shift+Enter 新建）');
      list.append(empty);
    }
    list.dataset.count = String(matches.length);
  };
  const commit = (parentId: string) => {
    overlay.remove();
    return deps.services.enqueue(() => move(parentId));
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
      if (event.shiftKey && !scoped) {
        void deps.services.enqueue(async () => {
          const name = input.value.trim() || t('新建文件夹');
          await deps.services.save();
          const { node: created } = await deps.services.request<{ node: Material }>('create', {
            kind: 'folder',
            parentId: null,
            title: name,
          });
          deps.state.recordCreation(created);
          overlay.remove();
          await move(created.id);
        });
        return;
      }
      const row = rows[cursor];
      if (row?.dataset.id !== undefined) void commit(row.dataset.id);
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
  if (targets.some(isProtectedTodoFolder)) {
    deps.services.message(t('默认文件夹和「日记」「恢复」不能删除，请使用「清空」。'));
    return;
  }
  if (deps.state.confirmDelete()) {
    const confirmed = await deps.services.ask(
      t('删除全部卡片'),
      '',
      t('删除选中的 {0} 项？可撤销（Ctrl+Z）或到垃圾桶恢复。', targets.length),
    );
    if (!confirmed) return;
  }
  await deps.services.enqueue(async () => {
    await deps.services.save();
    const ids = targets.map(node => node.id);
    const parents = new Set<string | null>([null]);
    for (const node of targets) parents.add(node.parentId);
    for (const node of targets) {
      const result = await deps.services.request<{ destinationId: string | null }>('remove', {
        id: node.id,
        mode: 'branch',
      });
      parents.add(result.destinationId);
      deps.state.forgetDraft(node.id);
    }
    deps.state.recordUndo({
      run: async applied => {
        await deps.services.save();
        for (const id of ids)
          await deps.services
            .request<{ parentId: string | null; title: string } | null>('trashRestore', { id })
            .catch(() => null);
        applied();
        await deps.refresh.anchors();
        await deps.tree.refresh([...parents]);
        await deps.refresh.relations();
        await deps.refresh.counts();
        if (deps.state.browser.visible) void deps.state.browser.refresh();
        deps.services.message(t('已撤销删除：{0} 项', ids.length));
      },
    });
    await deps.refresh.afterDirectoryRemoval([...parents]);
    deps.services.message(t('已删除 {0} 项，可用 Ctrl+Z 撤销。', ids.length));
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
  const cardIds = nodes.filter(node => node.kind !== 'folder').map(node => node.id);
  if (cardIds.length && deps.services.evaluateTodo) {
    item('待办评价', () => deps.services.evaluateTodo!(cardIds));
  }
  item('移至…', () => void openMovePicker(deps, nodes[0]!));
  item('删除所有卡片', () => void removeMany(deps, nodes), true);
  if (arrangeContextMenu(menu, 'selection')) {
    markMenuTones(menu);
    positionMenu(menu, event);
  } else menu.hidden = true;
}
