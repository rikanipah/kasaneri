/** 浏览窗口的分隔条拖拽缩放与选中状态栏高亮更新。 */
import { classifyHoldSelection } from '../../core/hold-guard';
import { t } from '../../core/i18n';
import type { CardPickOptions, CatalogRow, CatalogTreeNode, TreeNode } from '../../core/model';

import type { TreeActions } from '../trees';

export interface BrowserActions {
  run: (task: () => Promise<void>) => Promise<void>;
  beforeOpen: () => Promise<void>;
  beforeQuery: () => Promise<void>;
  openWindow: (id: string) => void;
  setRetention: (ids: string[], hold: boolean) => Promise<void>;
  setEnabled: (ids: string[], enabled: boolean) => Promise<boolean | void>;
  resetTodo: (ids: string[]) => Promise<boolean>;
  move: (ids: string[]) => Promise<void>;
  exportCards?: (ids: string[], anchor: HTMLElement) => Promise<void>;
  moveTree: TreeActions['move'];
  moveAsParent: TreeActions['moveAsParent'];
  remove: (ids: string[]) => Promise<void>;
  context: (row: { id: string; kind: TreeNode['kind']; deletedAt: string | null }, event: MouseEvent) => void;
  reviewMemory: (id: string) => HTMLElement;
  contentChanged: (id: string) => Promise<void>;
  closed: () => Promise<void>;
  visibility: (visible: boolean) => void;
  closeLabel?: string;
}

type BrowserCard = CatalogTreeNode | CatalogRow;

export interface BrowserFooterHost {
  readonly pickOptions: CardPickOptions | null;
  readonly zone: 'main' | 'review' | 'system';
  readonly folderId: string | null;
  readonly selectedIds: Set<string>;
  readonly nodes: Map<string, BrowserCard>;
  readonly hasExportCards: boolean;
  element(id: string): HTMLElement;
  selectedCards(): BrowserCard[];
  enabled(node: BrowserCard): BrowserCard['reviewEnabled'];
  refresh(): void;
  reload(): Promise<void>;
  setRetention(ids: string[], hold: boolean): Promise<void>;
  setEnabled(ids: string[], enabled: boolean): Promise<boolean | void>;
  resetTodo(ids: string[]): Promise<boolean>;
  move(ids: string[]): Promise<void>;
  exportCards(ids: string[], anchor: HTMLElement): Promise<void>;
  remove(ids: string[]): Promise<void>;
  runAction(task: () => Promise<void>): void;
}

const held = (node: BrowserCard) => !!node.hold || ('state' in node && node.state === 'hold');

function selectionKind(nodes: BrowserCard[]) {
  return classifyHoldSelection(
    nodes.map(n => n.id),
    new Set(nodes.filter(held).map(n => n.id)),
  );
}

function blockedEnrollment(nodes: BrowserCard[]) {
  return nodes.some(node => node.kind === 'folder' || !!node.deletedAt || held(node));
}

export function bindBrowserFooter(host: BrowserFooterHost): void {
  host.element('browser-refresh').onclick = () => host.refresh();
  host.element('browser-add').onclick = () =>
    host.runAction(async () => {
      let deckId: string | null = null;
      if (host.zone === 'review') {
        const selected = host.selectedCards()[0];
        const path = selected
          ? await window.reading.request<TreeNode[]>('zonePath', { zone: 'review', id: selected.id })
          : [];
        deckId = path.at(-1)?.parentId ?? host.folderId;
      }
      await window.reading.openAddCardWindow(deckId);
    });
  const changeEnrollment = (resume: boolean) => {
    const nodes = host.selectedCards();
    if (!nodes.length || blockedEnrollment(nodes)) return;
    const ids = nodes.map(node => node.id);
    const enabled = resume || (nodes.length === 1 && !host.enabled(nodes[0]));
    host.runAction(async () => {
      if ((await host.setEnabled(ids, enabled)) !== false) await host.reload();
    });
  };
  host.element('browser-enabled').onclick = () => changeEnrollment(false);
  host.element('browser-resume').onclick = () => changeEnrollment(true);
  const reset = host.element('browser-reset-todo');
  if (reset)
    reset.onclick = () => {
      const nodes = host.selectedCards();
      if (host.pickOptions || nodes.length < 2 || nodes.length !== host.selectedIds.size || blockedEnrollment(nodes))
        return;
      const ids = nodes.map(node => node.id);
      host.runAction(async () => {
        const query = host.element('browser-query') as HTMLInputElement;
        const before = query.value;
        if (!(await host.resetTodo(ids))) return;
        await host.reload();
        // 确认框关闭后可能回到搜索框。让紧接着的撤销作用于本批，保留等待期间的新输入。
        if (query.ownerDocument.activeElement === query && query.value === before) reset.focus({ preventScroll: true });
      });
    };
  host.element('browser-retention').onclick = () => {
    const nodes = host.selectedCards();
    const kind = selectionKind(nodes);
    if (kind === 'mixed' || !nodes.length || nodes.some(n => n.kind === 'folder' || n.deletedAt)) return;
    const ids = nodes.map(n => n.id);
    host.runAction(async () => {
      await host.setRetention(ids, kind === 'normal');
      await host.reload();
    });
  };
  host.element('browser-move').onclick = () => {
    const nodes = host.selectedCards();
    if (!nodes.length || nodes.some(held)) return;
    const ids = nodes.map(n => n.id);
    host.runAction(() => host.move(ids));
  };
  const exportBtn = host.element('browser-export');
  exportBtn.onclick = () => {
    if (host.selectedCards().some(held)) return;
    const ids = [...host.selectedIds].filter(id => !host.nodes.get(id)?.deletedAt);
    if (ids.length && host.hasExportCards) host.runAction(() => host.exportCards(ids, exportBtn));
  };
  host.element('browser-delete').onclick = () => {
    const nodes = host.selectedCards();
    if (selectionKind(nodes) === 'mixed') return;
    const ids = nodes.filter(node => !host.nodes.get(node.id)?.deletedAt).map(node => node.id);
    if (ids.length) host.runAction(() => host.remove(ids));
  };
}

export interface BrowserLayoutHost {
  readonly host: HTMLElement;
  readonly rule: HTMLElement;
  readonly title: HTMLElement;
  ratio: number;
  readonly zone: 'main' | 'review' | 'system';
  readonly pickOptions: CardPickOptions | null;
  readonly total: number;
  readonly selectedIds: Set<string>;
  readonly nodes: Map<string, BrowserCard>;
  readonly hasExportCards: boolean;
  element(id: string): HTMLElement;
  selectedCards(): BrowserCard[];
  enabled(node: BrowserCard): BrowserCard['reviewEnabled'];
  finishSelection(confirm: boolean): Promise<void>;
  runAction(task: () => Promise<void>): void;
}

export function bindBrowserResize(host: BrowserLayoutHost): void {
  host.rule.onpointerdown = event => {
    if (event.button !== 0) return;
    event.preventDefault();
    host.rule.setPointerCapture(event.pointerId);
    const body = host.host.parentElement!.getBoundingClientRect();
    host.rule.onpointermove = pointer => {
      host.ratio = Math.max(22, Math.min(65, ((pointer.clientY - body.top) / body.height) * 100));
      applyBrowserRatio(host);
    };
    host.rule.onpointerup = () => {
      host.rule.onpointermove = null;
      host.rule.onpointerup = null;
      void window.reading.request('settingSet', { key: 'browserSplit', value: host.ratio });
    };
  };
  const separator = host.element('browser-info-rule');
  separator.onpointerdown = event => {
    if (event.button !== 0) return;
    event.preventDefault();
    separator.setPointerCapture(event.pointerId);
    const body = host.host.querySelector('.browser-body')!.getBoundingClientRect();
    const apply = (x: number) =>
      host.host.style.setProperty(
        '--browser-editor-width',
        Math.round(Math.max(280, Math.min(body.width * 0.72, body.right - x))) + 'px',
      );
    separator.onpointermove = pointer => apply(pointer.clientX);
    const finish = () => {
      separator.onpointermove = null;
      separator.onpointerup = null;
      separator.onpointercancel = null;
      void window.reading.request('settingSet', {
        key: 'browserEditorWidth',
        value: host.element('browser-information').getBoundingClientRect().width,
      });
    };
    separator.onpointerup = finish;
    separator.onpointercancel = finish;
  };
}

export function applyBrowserRatio(host: BrowserLayoutHost): void {
  host.host.style.flexBasis = host.ratio + '%';
  host.rule.setAttribute('aria-valuenow', String(Math.round(host.ratio)));
}

export function highlightBrowserSelection(host: BrowserLayoutHost): void {
  const nodes = host.selectedCards(),
    multi = nodes.length > 1;
  const kind = selectionKind(nodes);
  const allHold = kind === 'hold',
    mixed = kind === 'mixed';
  const warning = host.element('browser-retention-alert');
  if (warning) warning.hidden = !mixed;
  const retention = host.element('browser-retention') as HTMLButtonElement;
  if (retention) {
    retention.hidden = !!host.pickOptions;
    retention.disabled = mixed || !nodes.length || nodes.some(n => n.kind === 'folder' || !!n.deletedAt);
    retention.textContent = allHold ? t('取消留存判断') : t('留存判断');
  }
  const enabled = host.element('browser-enabled') as HTMLButtonElement;
  const blocked = blockedEnrollment(nodes);
  enabled.hidden = allHold;
  enabled.disabled = !nodes.length || blocked;
  enabled.textContent = multi
    ? t('暂停 / 搁置')
    : nodes[0]?.kind === 'cloze'
      ? host.enabled(nodes[0])
        ? t('暂停复习')
        : t('加入复习')
      : nodes[0] && host.enabled(nodes[0])
        ? t('搁置')
        : t('恢复待办');
  const resume = host.element('browser-resume') as HTMLButtonElement;
  resume.hidden = !multi || allHold;
  resume.disabled = blocked || !nodes.some(node => !host.enabled(node));
  const reset = host.element('browser-reset-todo') as HTMLButtonElement;
  if (reset) {
    reset.hidden = !!host.pickOptions || !multi || allHold;
    reset.disabled = reset.hidden || blocked || nodes.length !== host.selectedIds.size;
  }
  const move = host.element('browser-move') as HTMLButtonElement;
  move.hidden = allHold;
  move.disabled = !nodes.length || allHold || mixed;
  const exportBtn = host.element('browser-export') as HTMLButtonElement;
  const allowExport = host.zone === 'main' && !host.pickOptions && host.hasExportCards;
  exportBtn.hidden = !allowExport || allHold;
  exportBtn.disabled =
    allHold || mixed || !allowExport || ![...host.selectedIds].some(id => !host.nodes.get(id)?.deletedAt);
  (host.element('browser-delete') as HTMLButtonElement).disabled = !nodes.length || mixed;
  const heading = host.zone === 'review' ? t('复习浏览') : host.zone === 'system' ? t('体系浏览') : t('待办浏览');
  const text = host.selectedIds.size
    ? t('{0}（共 {1} 张 · 已选 {2} 张）', heading, host.total, host.selectedIds.size)
    : t('{0}（共 {1} 张）', heading, host.total);
  host.title.textContent = text;
  if (host.title.isConnected) document.title = text;
  const footer = host.element('browser-selection');
  footer.replaceChildren();
  if (host.selectedIds.size) {
    const confirm = document.createElement('button');
    confirm.textContent = t('确定');
    confirm.type = 'button';
    confirm.disabled = !!host.pickOptions && !host.pickOptions.multiple && host.selectedIds.size !== 1;
    confirm.onclick = () => host.runAction(() => host.finishSelection(true));
    const cancel = document.createElement('button');
    cancel.textContent = t('取消');
    cancel.type = 'button';
    cancel.onclick = () => host.runAction(() => host.finishSelection(false));
    footer.append(confirm, cancel);
  }
}

export async function finishBrowserSelection(
  host: {
    readonly pickOptions: CardPickOptions | null;
    readonly selectedIds: Set<string>;
    hide(): void;
    closed(): Promise<void>;
  },
  confirm: boolean,
): Promise<void> {
  if (host.pickOptions) {
    const ids = [...host.selectedIds];
    if (confirm && (!ids.length || (!host.pickOptions.multiple && ids.length !== 1))) return;
    const selection = confirm ? (host.pickOptions.multiple ? ids : ids[0]) : null;
    if (!(await window.reading.finishCardSelection(selection))) return;
  }
  host.hide();
  await host.closed();
}

export function mountBrowserShell(host: HTMLElement): void {
  host.innerHTML = `
      <div class="browser-toolbar"><input id="browser-query" type="search" autocomplete="off" aria-label="${t('搜索卡片')}" placeholder="${t('搜索标题、正文或答案…（回车搜索；@Z 主题 / @J 检测 / @T 提取 / @B 标签）')}"><button id="browser-expand" type="button"></button></div>
      <div class="browser-body"><div id="browser-table-pane" hidden></div><div class="browser-tree-pane">
        <div id="browser-hscroll" class="tree-hscroll" hidden><div class="tree-hscroll-thumb"></div></div>
        <div id="browser-card-tree" role="tree" aria-label="${t('卡片列表')}"></div>
        </div><div id="browser-info-rule" role="separator" aria-orientation="vertical" tabindex="0"></div>
        <aside id="browser-information" aria-label="${t('卡片信息')}"></aside></div>
      <div id="browser-retention-alert" role="alert" hidden>${t('所选卡片中包含处于留存判断的卡片，无法执行此操作。请分开选择。')}</div>
      <div class="browser-footer"><button id="browser-refresh">${t('刷新')}</button><button id="browser-add">${t('添加卡片')}</button>
        <button id="browser-enabled" disabled>${t('暂停')}</button><button id="browser-resume" hidden>${t('加入 / 恢复')}</button>
        <button type="button" id="browser-reset-todo" disabled hidden>${t('重置卡片待办数据…')}</button>
        <button type="button" id="browser-retention" disabled>${t('留存判断')}</button>
        <button id="browser-move" disabled>${t('移至…')}</button><button id="browser-export" disabled hidden>${t('导出…')}</button><button id="browser-delete" class="danger" disabled>${t('删除')}</button>
        <span id="browser-selection" class="browser-hint" aria-live="polite"></span></div>`;
}
