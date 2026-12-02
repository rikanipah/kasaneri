import { t } from '../core/i18n';
import { anchorSpans, highlightOfKind } from '../content/anchors';
import { readLegacyDocument } from '../core/attachment-document';
import type { Anchor, Material } from '../core/model';
import type { Draft } from './draft';
import {cardChoiceKind,cardChoiceLabel,cardChoiceRow} from './card-choice';
import { applyMenuTone, markMenuTones, positionMenu as positionContextMenu, type MenuTone } from './context-menu';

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
  refreshRelations: () => Promise<void>;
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
    prerequisite?: 'parent' | 'child',
  ) => Promise<void>;
  isDirected: (id: string) => boolean;
  pickRelatedCard: (draft: Draft, section: 'question' | 'answer', from: number, to: number, relation: 'parent' | 'sibling' | 'child') => void;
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

  function showMenu(menu: HTMLElement, event: MouseEvent): void {
    markMenuTones(menu);
    positionContextMenu(menu, event);
  }

  function menuItem(label: string, action: () => void, container = menuElement(), danger = false, toneLabel = label): void {
    const menu = menuElement();
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.setAttribute('role', 'menuitem');
    button.classList.toggle('danger', danger);
    applyMenuTone(button, toneLabel);
    button.onmousedown = event => event.preventDefault();
    button.onclick = () => {
      menu.hidden = true;
      action();
    };
    container.append(button);
  }

  function menuStep(label: string, run: () => void, tone?: MenuTone): void {
    const menu = menuElement();
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = t(label);
    button.setAttribute('role', 'menuitem');
    button.onmousedown = event => event.preventDefault();
    button.onclick = run;
    applyMenuTone(button, label, tone);
    menu.append(button);
  }

  function showAnchorMenu(event: MouseEvent, ids: string[], section: 'question' | 'answer'): void {
    cancelReselection();
    const draft = deps.current();
    const editor = deps.editorFor(section);
    if (!draft || !editor) return;
    const menu = menuElement();
    const actions = (id: string) => {
      menu.replaceChildren();
      const directed = deps.isDirected(id);
      menuItem(t('重新选择高亮区域'), () => reselectAnchor(draft, section, id, directed));
      menuStep('转为关联卡片', () => {
        menu.replaceChildren();
        for (const [label, relation] of [
          ['转为关联父卡', 'parent'], ['转为关联同级卡', 'sibling'], ['转为关联子卡', 'child'],
        ] as const) {
          menuItem(t(label), () => void deps.enqueue(async () => {
            if (deps.current() !== draft) return;
            await deps.save();
            const changed = await deps.request<boolean>('convertHighlight', {
              sourceId: draft.note.id, targetId: id, section, revision: draft.note.revision, relation, directed,
            });
            if (!changed) return;
            await Promise.all([deps.refreshAnchors(), deps.refreshRelations(), deps.refreshCounts()]);
          }), menu, false, label);
        }
        showMenu(menu, event);
      });
      if (!directed) menuItem(t('同步至子卡片'), () => void deps.enqueue(() => syncAnchorToChild(draft, id)));
      menuItem(t('在记忆树聚焦'), () => deps.focusInMemoryTree(id));
      menuItem(t('删除高亮'), () => void deps.enqueue(async () => {
        await deps.save();
        await deps.request('removeHighlight', directed ? { id, sourceId: draft.note.id } : { id });
        await deps.refreshAnchors();
      }), menu, true);
      showMenu(menu, event);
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
          showMenu(menu, event);
        }).catch(() => {});
      }
      showMenu(menu, event);
    };
    if (ids.length === 1) {
      actions(ids[0]);
      return;
    }
    showCardList(ids);
  }

  function showNewCardMenu(draft: Draft, section: 'question' | 'answer', from: number, to: number, event: MouseEvent): void {
    const menu = menuElement();
    menu.replaceChildren();
    menuStep('新建父卡片', () => showNewCardTypeMenu('parent', draft, section, from, to, event));
    menuStep('新建同级卡片', () => showNewCardTypeMenu('sibling', draft, section, from, to, event));
    menuStep('新建子卡片', () => showNewCardTypeMenu('child', draft, section, from, to, event));
    showMenu(menu, event);
  }

  function showNewCardTypeMenu(relation: 'parent' | 'sibling' | 'child', draft: Draft, section: 'question' | 'answer', from: number, to: number, event: MouseEvent): void {
    const menu = menuElement();
    menu.replaceChildren();
    for (const [label, kind] of [['主题', 'topic'], ['检测卡', 'cloze'], ['提取', 'material']] as const) {
      menuStep(label, () => {
        menu.hidden = true;
        void deps.createRelativeCard(relation, kind, draft, section, from, to);
      });
    }
    showMenu(menu, event);
  }

  const prerequisiteKinds: ReadonlyArray<'topic' | 'material' | 'cloze'> = ['cloze'];
  const prerequisiteTones = new Set(prerequisiteKinds.map(kind => highlightOfKind(kind)));
  const prerequisiteTone = prerequisiteTones.size === 1 ? highlightOfKind(prerequisiteKinds[0]) : 'white';

  function showPrerequisiteMenu(draft: Draft, section: 'question' | 'answer', from: number, to: number, event: MouseEvent): void {
    const menu = menuElement();
    menu.replaceChildren();
    for (const [label, relation] of [['新建先修子卡', 'child'], ['新建先修父卡', 'parent']] as const) {
      const create = (kind: 'topic' | 'material' | 'cloze') => {
        menu.hidden = true;
        void deps.createRelativeCard(relation, kind, draft, section, from, to, relation);
      };
      menuStep(label, () => {
        if (prerequisiteKinds.length === 1) {
          create(prerequisiteKinds[0]);
          return;
        }
        menu.replaceChildren();
        const labels = {topic: '主题', cloze: '检测卡', material: '提取'};
        for (const kind of prerequisiteKinds) menuStep(labels[kind], () => create(kind), highlightOfKind(kind));
        showMenu(menu, event);
      }, prerequisiteTone);
    }
    showMenu(menu, event);
  }

  async function showSelectionAnchorMenu(event: MouseEvent, section: 'question' | 'answer', from: number, to: number): Promise<void> {
    const draft = deps.current();
    if (!draft || from >= to) return;
    cancelReselection();
    const menu = menuElement();
    menu.replaceChildren();
    menuStep('新建直属卡片', () => showNewCardMenu(draft, section, from, to, event));
    if (draft.note.kind === 'cloze') {
      menuStep('新建先修卡片', () => showPrerequisiteMenu(draft, section, from, to, event), prerequisiteTone);
    }
    menuStep('新建关联卡片', () => showRelatedMenu(draft, section, from, to, event));
    menuStep('定向直属卡片', () => showDirectTargetMenu(draft, section, from, to, event));
    showMenu(menu, event);
  }

  function showRelatedMenu(draft: Draft, section: 'question' | 'answer', from: number, to: number, event: MouseEvent): void {
    const menu = menuElement();
    menu.replaceChildren();
    for (const [label, relation] of [
      ['新建父级关联卡片', 'parent'],
      ['新建同级关联卡片', 'sibling'],
      ['新建子级关联卡片', 'child'],
    ] as const) {
      menuStep(label, () => {
        menu.hidden = true;
        deps.pickRelatedCard(draft, section, from, to, relation);
      });
    }
    showMenu(menu, event);
  }

  function showDirectTargetMenu(draft: Draft, section: 'question' | 'answer', from: number, to: number,
    event: MouseEvent): void {
    const selectedSource = section === 'answer' ? draft.answer : draft.content;
    const menu = menuElement();
    menu.replaceChildren();
    for (const [label, scope] of [
      ['定向直属父卡片', 'parent'], ['定向直属子卡片', 'child'], ['定向直属同级卡片', 'sibling'],
    ] as const) {
      menuItem(t(label), () => void window.reading.pickCard({ sourceId: draft.note.id, kind: 'related', scope })
        .then(id => {
          if (!id) return;
          return deps.enqueue(async () => {
            if (deps.current() !== draft) return;
            await deps.save();
            if ((section === 'answer' ? draft.answer : draft.content) !== selectedSource)
              throw Error(t('来源正文已改变，请重新选择。'));
            await deps.request('setAnchor', {
              id, from, to, section, sourceId: draft.note.id, sourceRevision: draft.note.revision, directoryScope: scope,
            });
            await deps.refreshAnchors();
            await deps.refreshRelations();
          });
        }).catch(error => void deps.enqueue(async () => { throw error; })), menu, false, label);
    }
    showMenu(menu, event);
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
            else await deps.request('setAnchor', { id, from: start, to: end, section, sourceId: draft.note.id, sourceRevision: draft.note.revision });
            await deps.refreshAnchors();
          });
        }, actions);
        menuItem(t('取消'), cancelReselection, actions);
        showMenu(menu, event);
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
