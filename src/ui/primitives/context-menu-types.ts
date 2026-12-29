/** 上下文菜单依赖契约、菜单定位与回收站菜单渲染。 */
import { t } from '../../core/i18n';
import type { Anchor, LaunchRequest, NodeKind, StudyRequest, StudySnapshot, TreeNode } from '../../core/model';
import type { AskFn } from './ask-dialog';
import type { UndoEntry } from './undo-stack';
import { markMenuTones, type MenuTone } from './menu-tones';

let contextMenuArranger: ((menu: HTMLElement, kind: string) => boolean) | null = null;

/** 注册上下文菜单自定义排序器（由设置子包在初始化时挂载）。 */
export function registerContextMenuArranger(fn: (menu: HTMLElement, kind: string) => boolean): void {
  contextMenuArranger = fn;
}

export function arrangeContextMenu(menu: HTMLElement, kind: string): boolean {
  return contextMenuArranger ? contextMenuArranger(menu, kind) : !!menu.querySelector('button:not([hidden])');
}

export const menuElement = () => document.getElementById('context-menu') as HTMLElement;

export type CardFlags = {
  enabled?: boolean;
  reviewEnabled?: boolean;
  pushEnabled?: boolean;
  buried?: boolean;
  buriedReview?: boolean;
  buriedTodo?: boolean;
  hold?: boolean;
  reviewed?: boolean;
  dismissed?: boolean;
};

export function canGradeTreeReading(flags?: CardFlags | null): boolean {
  return !!flags?.pushEnabled && !flags.reviewEnabled && !flags.hold && !flags.dismissed && !flags.buriedTodo;
}

export type ContextMenuDeps = {
  services: {
    ask: AskFn;
    confirmTodoReset(batch: boolean, description: string): Promise<null | (() => Promise<void>)>;
    request: <T = unknown>(action: string, payload?: unknown) => Promise<T>;
    studyRequest: StudyRequest;
    enqueue: (action: () => Promise<void>) => Promise<void>;
    save: () => Promise<void>;
    message: (text: string) => void;
    recordUndo: (entry: UndoEntry) => void;
    dropCardUndo?: (cardId: string) => void;
  };
  views: {
    currentCardId: () => string | null;
    gradeTreeReading?: (id: string, action: 'read' | 'later' | 'dismiss') => void;
    session: {
      study: StudySnapshot | null;
      start(mode: 'cards' | 'reading', folderId?: string): Promise<void>;
      present(): Promise<void>;
      applyPresentation(): void;
      renderControls(): void;
      refreshSnapshot(): Promise<StudySnapshot | null>;
    };
    tree: { selectedForMove(node: TreeNode): TreeNode[] };
    focusInTree: { label: string; run(id: string): Promise<void> } | null;
    treeRefresh(parentId: string | null): Promise<void>;
    browser: { visible: boolean; refresh(): void; hasConflict(id: string): boolean; openConflict(id: string): void };
  };
  nodes: {
    showSelectionMenu(nodes: TreeNode[], event: MouseEvent): void;
    showMovePicker(node: TreeNode): void;
    setActiveFolder(id: string | null): void;
    newNode(
      kind: 'folder' | 'topic' | 'material' | 'cloze',
      parentId: string | null,
      content?: string,
      anchor?: { from: number; to: number; section: 'question' | 'answer'; revision: number },
      options?: { jump?: boolean; wrapId?: string; stayInBrowser?: boolean },
    ): Promise<void>;
    rename(node: TreeNode): Promise<void>;
    remove(node: TreeNode, mode?: 'single' | 'branch'): Promise<void>;
    clear(node: TreeNode): Promise<void>;
    open: (id: string, source?: Anchor, force?: boolean) => Promise<void>;
  };
  actions: {
    openStatistics(folderId?: string): Promise<void>;
    openCardInfo(id: string): Promise<void>;
    prerequisiteItems(id: string): ReadonlyArray<readonly [string, () => void, { tone?: MenuTone }?]>;
    createRelated(id: string, relation: 'parent' | 'child' | 'sibling'): void;
    convertToRelated(id: string): void;
    launchCurrent(id: string): Promise<void>;
    setLaunch(id: string): Promise<void>;
    loadLaunch(id: string): Promise<LaunchRequest | undefined>;
    openTerminal(cwd?: string): void;
  };
  refresh: {
    counts: () => Promise<void>;
    anchors: () => Promise<void>;
    relations: () => Promise<void>;
    patchCardFlags: (id: string, patch: CardFlags) => void;
    applyCardBadge: () => void;
  };
};

export function treeReadingButtons(
  views: ContextMenuDeps['views'],
  node: TreeNode,
  item: (label: string, run: () => void) => HTMLButtonElement,
  menu: HTMLElement,
  onEnrollCloze?: () => void,
): HTMLButtonElement[] {
  const grade = views.gradeTreeReading;
  if (!grade || views.session.study?.item?.id === node.id) return [];
  menu.append(document.createElement('hr'));
  const heading = document.createElement('div');
  heading.className = 'context-menu-title';
  heading.textContent = t('待办评价');
  menu.append(heading);
  const buttons = [
    item('读完', () => grade(node.id, 'read')),
    item('稍后', () => grade(node.id, 'later')),
    item('置于末尾', () => {}),
  ];
  if (node.kind === 'cloze') {
    if (onEnrollCloze) buttons.push(item('加入复习', onEnrollCloze));
  } else {
    buttons.push(item('完成', () => grade(node.id, 'dismiss')));
  }
  for (const button of buttons) button.disabled = true;
  return buttons;
}

export function positionMenu(menu: HTMLElement, event: MouseEvent): void {
  if (!menu.querySelector('.library-switcher-scroll')) menu.classList.remove('library-switcher-menu');
  menu.style.maxHeight = '';
  menu.hidden = false;
  const top = Math.max(6, Math.min(event.clientY, innerHeight - menu.offsetHeight - 6));
  menu.style.left = Math.max(6, Math.min(event.clientX, innerWidth - menu.offsetWidth - 6)) + 'px';
  menu.style.top = top + 'px';
  menu.style.maxHeight = Math.max(120, innerHeight - top - 8) + 'px';
}

export function showBrowserTrashContext(
  deps: ContextMenuDeps,
  row: { id: string; kind: NodeKind; deletedAt: string | null },
  event: MouseEvent,
): void {
  const menu = menuElement();
  menu.replaceChildren();
  const item = (text: string, action: () => void) => {
    const button = document.createElement('button');
    button.textContent = t(text);
    button.dataset.action = text;
    button.onclick = () => {
      menu.hidden = true;
      action();
    };
    menu.append(button);
  };
  if (deps.views.browser.hasConflict(row.id)) item('冲突文件…', () => void deps.views.browser.openConflict(row.id));
  item(
    '恢复卡片',
    () =>
      void deps.services.enqueue(async () => {
        await deps.services.save();
        await deps.services.request('trashRestore', { id: row.id });
        await deps.refresh.anchors();
        await deps.views.treeRefresh(null);
        await deps.refresh.counts();
        if (deps.views.browser.visible) void deps.views.browser.refresh();
        deps.services.message(t('已从垃圾桶恢复这张卡片。'));
      }),
  );
  if (arrangeContextMenu(menu, 'browser')) {
    markMenuTones(menu);
    positionMenu(menu, event);
  } else menu.hidden = true;
}
