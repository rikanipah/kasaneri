import { t } from '../core/i18n';
import { arrangeContextMenu } from './context-menu-settings';
import type { Anchor, LaunchRequest, NodeKind, StudySnapshot, TreeNode } from '../core/model';
import type { StudyRequest } from '../study/contracts';
import type { CardFlags } from './session';
import type { UndoEntry } from './undo-stack';

const menuElement = () => document.getElementById('context-menu') as HTMLElement;

export type MenuTone = 'topic' | 'extract' | 'cloze' | 'related' | 'neutral' | 'white';

const MENU_TONES: Readonly<Record<string, MenuTone>> = {
  '主题': 'topic',
  '提取': 'extract',
  '检测卡': 'cloze',
  '新建直属卡片': 'white',
  '新建父卡片': 'neutral',
  '新建同级卡片': 'neutral',
  '新建子卡片': 'neutral',
  '新建关联卡片': 'related',
  '新建主题卡片': 'topic',
  '新建检测卡片': 'cloze',
  '新建提取卡片': 'extract',
  '转换为…': 'white',
  '转换为关联': 'related',
  '定向直属卡片': 'neutral',
  '定向直属父卡片': 'neutral',
  '定向直属同级卡片': 'neutral',
  '定向直属子卡片': 'neutral',
  '转为关联卡片': 'related',
  '转为关联父卡': 'related',
  '转为关联同级卡': 'related',
  '转为关联子卡': 'related',
  '新建主题': 'topic',
  '新建子主题': 'topic',
  '新建主题子卡片': 'topic',
  '转换为主题': 'topic',
  '新建提取': 'extract',
  '新建提取子卡片': 'extract',
  '转换为提取': 'extract',
  '新建检测卡': 'cloze',
  '新建检测子卡片(空)': 'cloze',
  '先修检测子卡片': 'cloze',
  '添加检测子卡片(空)': 'cloze',
  '添加先修子卡片': 'cloze',
  '添加先修父卡片': 'cloze',
  '添加主题子卡片': 'topic',
  '添加同级关联卡片': 'related',
  '添加父级关联卡片': 'related',
  '转换为检测卡': 'cloze',
  '新建同级关联卡片': 'related',
  '新建父级关联卡片': 'related',
  '新建子级关联卡片': 'related',
};

export function applyMenuTone(button: HTMLElement, label: string, tone = MENU_TONES[label]): void {
  if (tone) button.classList.add('tone-' + tone);
}

export function markMenuTones(menu: HTMLElement): void {
  menu.classList.toggle('has-tones', !!menu.querySelector('[class*="tone-"]'));
}

export type ContextMenuDeps = {
  currentCardId: () => string | null;
  session: {
    study: StudySnapshot | null;
    start(mode: 'cards' | 'reading', folderId?: string): Promise<void>;
    present(): Promise<void>;
    renderControls(): void;
  };
  tree: { selectedForMove(node: TreeNode): TreeNode[] };
  treeRefresh(parentId: string | null): Promise<void>;
  browser: { visible: boolean; refresh(): void; hasConflict(id: string): boolean; openConflict(id: string): void };
  showSelectionMenu(nodes: TreeNode[], event: MouseEvent): void;
  showMovePicker(node: TreeNode): void;
  setActiveFolder(id: string | null): void;
  newNode(
    kind: 'folder' | 'topic' | 'material' | 'cloze',
    parentId: string | null,
    content?: string,
    anchor?: { from: number; to: number; section: 'question' | 'answer'; revision: number },
    options?: { jump?: boolean; wrapId?: string },
  ): Promise<void>;
  rename(node: TreeNode): Promise<void>;
  openStatistics(folderId?: string): Promise<void>;
  openDeckSettings(folderId: string): Promise<void>;
  openCardInfo(id: string): Promise<void>;
  createMemoryChild(id: string, kind: 'topic' | 'material' | 'cloze', title?: string): Promise<void>;
  memoryActions(id: string, kind: 'topic' | 'material' | 'cloze'): ReadonlyArray<readonly [string, () => void, { tone?: MenuTone }?]>;
  createRelated(id: string, relation: 'parent' | 'child' | 'sibling'): void;
  convertToRelated(id: string): void;
  untitledCard: { topic: string; material: string; cloze: string };
  launchCurrent(id: string): Promise<void>;
  setLaunch(id: string): Promise<void>;
  loadLaunch(id: string): Promise<LaunchRequest | undefined>;
  openTerminal(cwd?: string): void;
  remove(node: TreeNode, mode?: 'single' | 'branch'): Promise<void>;
  ask(heading: string, initial: string, description?: string): Promise<string | null>;
  request: <T = any>(action: string, payload?: unknown) => Promise<T>;
  studyRequest: StudyRequest;
  enqueue: (action: () => Promise<void>) => Promise<void>;
  save: () => Promise<void>;
  message: (text: string) => void;
  recordUndo: (entry: UndoEntry) => void;
  refreshCounts: () => Promise<void>;
  refreshAnchors: () => Promise<void>;
  refreshRelations: () => Promise<void>;
  open: (id: string, source?: Anchor, force?: boolean) => Promise<void>;
  patchCardFlags: (id: string, patch: CardFlags) => void;
  applyCardBadge: () => void;
};

export function positionMenu(menu: HTMLElement, event: MouseEvent): void {
  menu.hidden = false;
  menu.style.left = Math.max(0, Math.min(event.clientX, innerWidth - menu.offsetWidth - 6)) + 'px';
  menu.style.top = Math.max(0, Math.min(event.clientY, innerHeight - menu.offsetHeight - 6)) + 'px';
}

export function showContextMenu(
  deps: ContextMenuDeps,
  node: TreeNode | null,
  event: MouseEvent,
  inBrowser = false,
  extra: Array<[string, () => void]> = [],
): void {
  if (node && !inBrowser) {
    const selected = deps.tree.selectedForMove(node);
    if (selected.length > 1 && selected.some(item => item.id === node.id)) {
      deps.showSelectionMenu(selected, event);
      return;
    }
  }
  const menu = menuElement();
  menu.replaceChildren();
  const item = (text: string, action: () => void, danger = false, id = text, tone?: MenuTone) => {
    const button = document.createElement('button');
    button.textContent = t(text);
    button.dataset.action = id;
    button.type = 'button';
    button.setAttribute('role', 'menuitem');
    button.className = danger ? 'danger' : '';
    applyMenuTone(button, text, tone);
    button.onclick = () => {
      menu.hidden = true;
      action();
    };
    menu.append(button);
    return button;
  };
  if (!node) {
    item('新建文件夹', () => void deps.newNode('folder', null));
  } else {
    item(t('修改显示名'), () => void deps.rename(node), false, '修改显示名');
    item('移至…', () => deps.showMovePicker(node));
    if (inBrowser && node.kind !== 'folder') {
      item('留存判定 / 取消', () => void deps.enqueue(async () => {
        const state = await deps.studyRequest('nodeStudy', { id: node.id });
        const hold = !state?.hold;
        await deps.studyRequest('setCardHold', { id: node.id, hold });
        if (deps.currentCardId() === node.id) {
          deps.patchCardFlags(node.id, { hold });
          deps.applyCardBadge();
        }
        deps.message(hold ? t('已加入留存判定。') : t('已取消留存判定。'));
      }));
    }
    if (node.kind === 'folder') {
      deps.setActiveFolder(node.id);
      item('进入复习', () => void deps.enqueue(() => deps.session.start('cards', node.id)));
      item('新建子文件夹', () => void deps.newNode('folder', node.id));
      item('新建主题', () => void deps.newNode('topic', node.id, undefined, undefined, { jump: true }));
      item('新建提取', () => void deps.newNode('material', node.id));
      item('新建检测卡', () => void deps.newNode('cloze', node.id));
      item('牌组统计', () => void deps.openStatistics(node.id));
      item('设置', () => void deps.openDeckSettings(node.id));
    } else {
      const createChild = (kind: 'topic' | 'material' | 'cloze') => inBrowser
        ? deps.newNode(kind, node.id, undefined, undefined, kind === 'topic' ? { jump: true } : {})
        : deps.createMemoryChild(node.id, kind, deps.untitledCard[kind]);
      const submenu = (label: string, populate: () => void, tone?: MenuTone) => {
        const button = item(label, () => {
          menu.replaceChildren();
          populate();
          markMenuTones(menu);
          positionMenu(menu, event);
        }, false, label, tone);
        button.setAttribute('aria-haspopup', 'menu');
      };
      const directions = [['新建父卡片', 'parent'], ['新建子卡片', 'child'], ['新建同级卡片', 'sibling']] as const;
      for (const [label, kind, tone] of [
        ['新建主题卡片', 'topic', 'topic'],
        ['新建检测卡片', 'cloze', 'cloze'],
        ['新建关联卡片', 'related', 'related'],
        ['新建提取卡片', 'material', 'extract'],
      ] as const) {
        submenu(label, () => {
          for (const [name, relation] of directions) item(name, () => {
            if (kind === 'related') deps.createRelated(node.id, relation);
            else if (relation === 'child') void createChild(kind);
            else void deps.newNode(kind, node.parentId, undefined, undefined, relation === 'parent' ? {wrapId: node.id} : {});
          }, false, name, tone);
        });
      }
      submenu('转换为…', () => {
        for (const [kind, label] of [['topic', '转换为主题'], ['cloze', '转换为检测卡']] as const) {
          if (node.kind === kind) continue;
          item(label, () => void deps.enqueue(async () => {
            await deps.save();
            await deps.request('changeKind', { id: node.id, kind });
            await deps.treeRefresh(node.parentId);
            if (deps.currentCardId() === node.id) await deps.open(node.id, undefined, true);
            if (deps.browser.visible) void deps.browser.refresh();
            await deps.refreshRelations();
            if (deps.session.study) {
              deps.session.study = await deps.studyRequest('reviewRefresh');
              await deps.session.present();
            }
            await deps.refreshCounts();
          }));
        }
        item('转换为关联', () => deps.convertToRelated(node.id));
      });
      if (node.kind === 'cloze') submenu('添加先修卡片', () => {
        for (const [label, action, options] of deps.memoryActions(node.id, 'cloze')) {
          if (label === '添加先修父卡片' || label === '添加先修子卡片') item(label, action, false, label, options?.tone);
        }
      }, 'cloze');
      item('卡片信息', () => void deps.openCardInfo(node.id));
      if (node.kind === 'cloze') {
        item('记录一次遗忘', () => void deps.enqueue(async () => {
          await deps.save();
          const eventId = await deps.studyRequest('recordForgotten', { id: node.id });
          deps.recordUndo({
            run: async applied => {
              await deps.save();
              deps.session.study = await deps.studyRequest('reviewUndo', { eventId });
              applied();
              if (deps.session.study) await deps.session.present();
              else await deps.refreshCounts();
              if (deps.browser.visible) void deps.browser.refresh();
            },
          });
          if (deps.session.study) {
            const previous = deps.session.study.item?.id;
            deps.session.study = await deps.studyRequest('reviewRefresh');
            if (previous !== deps.session.study.item?.id || previous === node.id && deps.currentCardId() === node.id) await deps.session.present();
            else deps.session.renderControls();
          }
          await deps.refreshCounts();
          if (deps.browser.visible) void deps.browser.refresh();
          deps.message(t('已记录一次遗忘，可按 Ctrl+Z 撤销。'));
        }));
        item('重置记忆信息…', () => void deps.enqueue(async () => {
          if (!await deps.ask(t('重置记忆信息'), '', t('将「{0}」重置为 FSRS 新卡？保留历史复习记录。', node.title))) return;
          await deps.save();
          const change = await deps.studyRequest('resetMemory', { id: node.id });
          const refresh = async () => {
            if (deps.session.study) {
              deps.session.study = await deps.studyRequest('reviewRefresh');
              await deps.session.present();
            } else await deps.refreshCounts();
            if (deps.browser.visible) void deps.browser.refresh();
          };
          deps.recordUndo({
            run: async applied => {
              await deps.save();
              await deps.studyRequest('restoreStudyEnabledBatch', { changes: [change] });
              applied();
              await refresh();
            },
          });
          await refresh();
          deps.message(t('已重置为新卡，可按 Ctrl+Z 撤销。'));
        }));
        item('清空记忆记录…', () => void deps.enqueue(async () => {
          if (!await deps.ask(t('清空记忆记录'), '', t('删除「{0}」的全部评价记录，按新卡直接进入复习？此操作不能撤销。', node.title))) return;
          await deps.save();
          await deps.studyRequest('clearMemoryHistory', { id: node.id });
          if (deps.session.study) {
            deps.session.study = await deps.studyRequest('reviewRefresh');
            await deps.session.present();
          } else await deps.refreshCounts();
          if (deps.browser.visible) void deps.browser.refresh();
          deps.message(t('已清空评价记录，这张卡按新卡进入复习。'));
        }));
      }
      const launchRun = item('运行启动命令', () => void deps.launchCurrent(node.id));
      launchRun.hidden = true;
      const launchSet = item('设置启动命令…', () => void deps.setLaunch(node.id));
      void deps.loadLaunch(node.id).then(launch => {
        launchRun.hidden = !launch;
        launchSet.textContent = launch ? t('修改启动命令…') : t('设置启动命令…');
      });
      item('内嵌终端', () => void deps.enqueue(async () => {
        const launch = await deps.loadLaunch(node.id);
        deps.openTerminal(launch?.cwd);
      }));
      let state = { enabled: true, reviewEnabled: false, pushEnabled: true };
      const toggle = item(node.kind === 'cloze' ? '加入复习' : '搁置', () => void deps.enqueue(async () => {
        await deps.save();
        await deps.studyRequest('setStudyEnabled', { id: node.id, enabled: node.kind === 'cloze' ? !state.reviewEnabled : !state.pushEnabled });
        await deps.refreshCounts();
        if (deps.session.study) {
          deps.session.study = await deps.studyRequest('reviewRefresh');
          await deps.session.present();
        }
        if (deps.browser.visible) void deps.browser.refresh();
      }));
      toggle.dataset.action = node.kind === 'cloze' ? '加入／暂停复习' : '搁置／恢复待办';
      const push = node.kind === 'cloze'
        ? item('搁置', () => void deps.enqueue(async () => {
          await deps.save();
          await deps.studyRequest('setPushEnabled', { id: node.id, enabled: !state.pushEnabled });
          await deps.refreshCounts();
          if (deps.session.study) {
            deps.session.study = await deps.studyRequest('reviewRefresh');
            await deps.session.present();
          }
          if (deps.browser.visible) void deps.browser.refresh();
        }))
        : null;
      if (push) push.dataset.action = '搁置／恢复待办';
      void deps.studyRequest('nodeStudy', { id: node.id }).then(value => {
        if (!value) return;
        state = value;
        toggle.textContent = node.kind === 'cloze' ? (state.reviewEnabled ? t('暂停复习') : t('加入复习')) : (state.pushEnabled ? t('搁置') : t('恢复待办'));
        if (push) {
          push.hidden = state.reviewEnabled;
          push.textContent = state.pushEnabled ? t('搁置') : t('恢复待办');
        }
      });
    }
    for (const [label, action] of extra) item(label, action);
    menu.append(document.createElement('hr'));
    if (node.kind === 'folder') {
      if (node.id !== 'folder:unfiled') item('仅删除文件夹', () => void deps.remove(node, 'single'), true);
      item('删除整个文件夹', () => void deps.remove(node), true);
    } else {
      item('仅删除此卡', () => void deps.remove(node, 'single'), true);
      item('删除全部卡片', () => void deps.remove(node), true);
    }
  }
  if (arrangeContextMenu(menu, inBrowser ? 'browser' : node?.kind ?? 'blank')) {
    markMenuTones(menu);
    positionMenu(menu, event);
  } else menu.hidden = true;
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
  if (deps.browser.hasConflict(row.id)) item('冲突文件…', () => void deps.browser.openConflict(row.id));
  item('恢复卡片', () => void deps.enqueue(async () => {
    await deps.save();
    await deps.request('trashRestore', { id: row.id });
    await deps.refreshAnchors();
    await deps.treeRefresh(null);
    await deps.refreshCounts();
    if (deps.browser.visible) void deps.browser.refresh();
    deps.message(t('已从垃圾桶恢复这张卡片。'));
  }));
  if (arrangeContextMenu(menu, 'browser')) {
    markMenuTones(menu);
    positionMenu(menu, event);
  } else menu.hidden = true;
}
