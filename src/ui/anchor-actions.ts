import { t } from '../core/i18n';
import { anchorSpans } from '../content/anchors';
import { readLegacyDocument } from '../core/attachment-document';
import type { Anchor, Material, TreeNode } from '../core/model';
import type { Draft } from './draft';
import {cardChoiceKind,cardChoiceLabel,cardChoiceRow} from './card-choice';
import { positionMenu as positionContextMenu } from './context-menu';

export type AnchorActionsDeps = {
  request: <T = any>(action: string, payload?: unknown) => Promise<T>;
  enqueue: (action: () => Promise<void>) => Promise<void>;
  save: () => Promise<void>;
  recordUndo: (entry: { run: (applied: () => void) => Promise<void> }) => void;
  open: (id: string, source?: Anchor, force?: boolean) => Promise<void>;
  current: () => Draft | null;
  editorFor: (section: 'question' | 'answer') => { view: any; sourcePosition: (offset: number) => number } | null;
  forgetDraft: (id: string) => void;
  refreshAnchors: () => Promise<void>;
  refreshCounts: () => Promise<void>;
  browser: {
    visible: () => boolean;
    hasUnsavedEdit: (id: string, content: string, answer: string) => boolean;
    reloadEdit: (id: string) => Promise<void>;
    refresh: () => void;
  };
  createRelativeCard: (
    relation: 'parent' | 'sibling' | 'child',
    kind: 'topic' | 'material' | 'cloze',
    draft: Draft,
    section: 'question' | 'answer',
    from: number,
    to: number,
  ) => Promise<void>;
  isDirected: (id: string) => boolean;
  pickRelatedCard: (draft: Draft, section: 'question' | 'answer', from: number, to: number) => void;
  focusInMemoryTree: (id: string) => void;
};

export type AnchorActions = {
  cancelReselection: () => void;
  showAnchorMenu: (event: MouseEvent, ids: string[], section: 'question' | 'answer') => void;
  showSelectionAnchorMenu: (event: MouseEvent, section: 'question' | 'answer', from: number, to: number) => Promise<void>;
};

export function createAnchorActions(deps: AnchorActionsDeps): AnchorActions {
  const menuElement = () => document.getElementById('context-menu') as HTMLElement;
  let reselection: AbortController | null = null;

  function cancelReselection(): void {
    reselection?.abort();
    reselection = null;
  }

  function menuItem(label: string, action: () => void, container = menuElement(), danger = false): void {
    const menu = menuElement();
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.setAttribute('role', 'menuitem');
    button.classList.toggle('danger', danger);
    button.onmousedown = event => event.preventDefault();
    button.onclick = () => {
      menu.hidden = true;
      action();
    };
    container.append(button);
  }

  function menuStep(label: string, run: () => void): void {
    const menu = menuElement();
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = t(label);
    button.setAttribute('role', 'menuitem');
    button.onmousedown = event => event.preventDefault();
    button.onclick = run;
    menu.append(button);
  }

  async function showAnchorMenu(event: MouseEvent, ids: string[], section: 'question' | 'answer'): Promise<void> {
    cancelReselection();
    const draft = deps.current();
    const editor = deps.editorFor(section);
    if (!draft || !editor) return;
    const selection = editor.view.state.selection.main;
    const from = editor.sourcePosition(selection.from), to = editor.sourcePosition(selection.to);
    const menu = menuElement();
    const actions = (id: string) => {
      menu.replaceChildren();
      const directed = deps.isDirected(id);
      menuItem(t('重新选择高亮区域'), () => reselectAnchor(draft, section, id, directed));
      if (!directed) menuItem(t('同步至子卡片'), () => void deps.enqueue(() => syncAnchorToChild(draft, id)));
      if (to > from) menuStep('新增高亮区', () => void openDirectedMenu(draft, section, from, to, event));
      menuItem(t('在记忆树聚焦'), () => deps.focusInMemoryTree(id));
      menuItem(t('删除高亮'), () => void deps.enqueue(async () => {
        await deps.save();
        await deps.request('removeHighlight', directed ? { id, sourceId: draft.note.id } : { id });
        await deps.refreshAnchors();
      }), menu, true);
      positionContextMenu(menu, event);
    };
    const showCardList = (list: string[]) => {
      menu.replaceChildren();
      for (const [index, id] of list.entries()) {
        if (index) menu.append(document.createElement('hr'));
        const row = cardChoiceRow(deps.isDirected(id) ? 'related' : 'topic', '…');
        row.button.onclick = () => actions(id);
        menu.append(row.button);
        void deps.request<Material | null>('get', { id }).then(child => {
          if (!child || !row.button.isConnected) return;
          row.setKind(cardChoiceKind(child, deps.isDirected(id)));
          row.setLabel(cardChoiceLabel(child));
          positionContextMenu(menu, event);
        }).catch(() => {});
      }
      positionContextMenu(menu, event);
    };
    const listInSelection = async (): Promise<string[]> => {
      try {
        const anchors = await deps.request<Array<{ id: string; anchor: Anchor }>>('anchors', { id: draft.note.id });
        const source = section === 'answer' ? draft.answer : draft.content;
        const inside = anchors.filter(entry => anchorSpans(source, entry.anchor)
          .some(span => span.start < to && span.end > from)).map(entry => entry.id);
        return inside.length ? inside : ids;
      } catch { return ids; }
    };
    if (to > from) {
      menu.replaceChildren();
      menuStep('选择高亮卡片', () => void listInSelection().then(showCardList));
      menuStep('新增高亮区', () => void openDirectedMenu(draft, section, from, to, event));
      positionContextMenu(menu, event);
      return;
    }
    if (ids.length === 1) {
      actions(ids[0]);
      return;
    }
    showCardList(ids);
  }

  function showNewCardMenu(draft: Draft, section: 'question' | 'answer', from: number, to: number, event: MouseEvent): void {
    const menu = menuElement();
    menu.replaceChildren();
    menuStep('新建父卡片', () => showNewCardTypeMenu('parent', draft, section, from, to));
    menuStep('新建同级卡片', () => showNewCardTypeMenu('sibling', draft, section, from, to));
    menuStep('新建子卡片', () => showNewCardTypeMenu('child', draft, section, from, to));
    positionContextMenu(menu, event);
  }

  function showNewCardTypeMenu(relation: 'parent' | 'sibling' | 'child', draft: Draft, section: 'question' | 'answer', from: number, to: number): void {
    const menu = menuElement();
    menu.replaceChildren();
    for (const [label, kind] of [['主题', 'topic'], ['检测卡', 'cloze'], ['提取', 'material']] as const) {
      menuStep(label, () => {
        menu.hidden = true;
        void deps.createRelativeCard(relation, kind, draft, section, from, to);
      });
    }
  }

  async function showSelectionAnchorMenu(event: MouseEvent, section: 'question' | 'answer', from: number, to: number): Promise<void> {
    const draft = deps.current();
    if (!draft || from >= to) return;
    const [page, anchors] = await Promise.all([
      deps.request<{ items: TreeNode[] }>('children', { parentId: draft.note.id }),
      deps.request<Array<{ id: string; anchor: Anchor }>>('anchors', { id: draft.note.id }).catch(() => []),
    ]);
    if (deps.current() !== draft) return;
    const anchored = new Set(anchors.map(entry => entry.id));
    const children = page.items.filter(node => node.kind !== 'folder');
    const menu = menuElement();
    menu.replaceChildren();
    menuStep('新建…卡片', () => showNewCardMenu(draft, section, from, to, event));
    menuStep('新增高亮区', () => showDirectedMenu(draft, section, from, to, event, children, anchored));
    positionContextMenu(menu, event);
  }

  async function openDirectedMenu(draft: Draft, section: 'question' | 'answer', from: number, to: number, event: MouseEvent): Promise<void> {
    if (from >= to) return;
    const [page, anchors] = await Promise.all([
      deps.request<{ items: TreeNode[] }>('children', { parentId: draft.note.id }),
      deps.request<Array<{ id: string; anchor: Anchor }>>('anchors', { id: draft.note.id }).catch(() => []),
    ]);
    if (deps.current() !== draft) return;
    showDirectedMenu(draft, section, from, to, event,
      page.items.filter(node => node.kind !== 'folder'),
      new Set(anchors.map(entry => entry.id)));
  }

  function showDirectedMenu(draft: Draft, section: 'question' | 'answer', from: number, to: number, event: MouseEvent,
    children: TreeNode[], anchored: ReadonlySet<string>): void {
    const menu = menuElement();
    menu.replaceChildren();
    menuStep('定向相关卡片', () => {
      menu.hidden = true;
      deps.pickRelatedCard(draft, section, from, to);
    });
    if (children.length) menuStep('定向子卡片', () => showDirectedChildMenu(draft, section, from, to, children, anchored));
    positionContextMenu(menu, event);
  }

  function showDirectedChildMenu(draft: Draft, section: 'question' | 'answer', from: number, to: number,
    children: TreeNode[], anchored: ReadonlySet<string>): void {
    const menu = menuElement();
    menu.replaceChildren();
    for (const child of children.slice(0, 40)) {
      const label = anchored.has(child.id)
        ? t('重新选择作为「{0}」的高亮区域', child.title)
        : t('作为「{0}」的高亮区域', child.title);
      menuItem(label, () => void deps.enqueue(async () => {
        await deps.save();
        await deps.request('setAnchor', { id: child.id, from, to, section, sourceId: draft.note.id, sourceRevision: draft.note.revision });
        await deps.refreshAnchors();
      }));
    }
  }

  function reselectAnchor(draft: Draft, section: 'question' | 'answer', id: string, directed = false): void {
    cancelReselection();
    const editor = deps.editorFor(section);
    if (!editor) return;
    const controller = new AbortController(), { signal } = controller;
    reselection = controller;
    let began = false;
    editor.view.dom.addEventListener('mousedown', (event: MouseEvent) => { began = event.button === 0; }, { signal, capture: true });
    window.addEventListener('mouseup', (event: MouseEvent) => {
      if (event.button !== 0 || !began) return;
      began = false;
      requestAnimationFrame(() => {
        if (signal.aborted || deps.current() !== draft) return;
        const { from, to } = editor.view.state.selection.main;
        if (from === to) return;
        const start = editor.sourcePosition(from), end = editor.sourcePosition(to);
        const source = section === 'answer' ? draft.answer : draft.content;
        if (!source.slice(start, end).trim()) return;
        const menu = menuElement();
        const actions = document.createElement('div');
        actions.className = 'anchor-selection-actions';
        menu.replaceChildren(actions);
        menuItem(t('确定'), () => {
          cancelReselection();
          void deps.enqueue(async () => {
            if (deps.current() !== draft) return;
            await deps.save();
            if ((section === 'answer' ? draft.answer : draft.content) !== source)
              throw Error(t('来源正文已改变，请重新选择。'));
            if (directed) await deps.request('setDirectedHighlight', {
              sourceId: draft.note.id, targetId: id, from: start, to: end, section, revision: draft.note.revision,
            });
            else await deps.request('setAnchor', { id, from: start, to: end, sourceId: draft.note.id, sourceRevision: draft.note.revision });
            await deps.refreshAnchors();
          });
        }, actions);
        menuItem(t('取消'), cancelReselection, actions);
        positionContextMenu(menu, event);
      });
    }, { signal, capture: true });
  }

  async function syncAnchorToChild(draft: Draft, id: string): Promise<void> {
    if (deps.current() !== draft) return;
    await deps.save();
    const child = await deps.request<Material | null>('get', { id });
    if (!child?.anchor || child.sourceId !== draft.note.id) throw Error(t('这张卡片没有锚点。'));
    const source = child.anchor.section === 'answer' ? draft.savedAnswer : draft.savedContent;
    const spans = anchorSpans(source, child.anchor);
    if (!spans.length) throw Error(t('来源正文已改变，请重新选择。'));
    const content = spans.map(span => source.slice(span.start, span.end)).join('');
    if (content === child.content) return;
    if (deps.browser.hasUnsavedEdit(id, child.content, child.answer)) throw Error(t('请先保存并关闭这张卡片的独立编辑窗口。'));
    const documents = { content: readLegacyDocument(content), answer: child.documents?.answer ?? readLegacyDocument(child.answer) };
    const { revision } = await deps.request<{ revision: number }>('save', { id, revision: child.revision, content, answer: child.answer, documents });
    deps.forgetDraft(id);
    deps.recordUndo({ run: async applied => {
      await deps.save();
      await deps.request('save', { id, revision, content: child.content, answer: child.answer, documents: child.documents });
      applied();
      deps.forgetDraft(id);
      if (deps.current()?.note.id === id) await deps.open(id, undefined, true);
      await deps.browser.reloadEdit(id);
      await deps.refreshCounts();
    } });
    await deps.browser.reloadEdit(id);
    if (deps.browser.visible()) void deps.browser.refresh();
    await deps.refreshCounts();
  }

  return { cancelReselection, showAnchorMenu, showSelectionAnchorMenu };
}
