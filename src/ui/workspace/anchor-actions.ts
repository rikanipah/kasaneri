/** 锚点与高亮相关的右键菜单、重选范围及派生卡片交互逻辑。 */
import { appendClipboardMenu, appendTextStyleMenu } from '../editor';
import { t } from '../../core/i18n';
import { anchorSpans } from '../../content/anchors';
import { readLegacyDocument } from '../../core/attachment-document';
import type { Material } from '../../core/model';
import type { Draft } from '../primitives';
import { applyMenuTone, markMenuTones, positionMenu as positionContextMenu, type MenuTone } from '../primitives';

import type { AnchorActions, AnchorActionsDeps } from './anchor-actions-deps';
import { renderAnchorContextMenu } from './anchor-menu';

export type { AnchorActions, AnchorActionsDeps };

export function createAnchorActions(groupedDeps: AnchorActionsDeps): AnchorActions {
  const deps = {
    ...groupedDeps.services,
    ...groupedDeps.editor,
    ...groupedDeps.views,
    ...groupedDeps.relations,
    refreshAnchors: groupedDeps.refresh.anchors,
    emit: groupedDeps.refresh.emit,
    refreshMemory: groupedDeps.refresh.memory,
  };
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

  function menuItem(
    label: string,
    action: () => void,
    container = menuElement(),
    danger = false,
    toneLabel = label,
  ): void {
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

  function showAnchorMenu(
    event: MouseEvent,
    ids: Array<{ id: string; prerequisite: boolean }>,
    section: 'question' | 'answer',
  ): void {
    renderAnchorContextMenu(
      {
        menuElement,
        cancelReselection,
        showMenu,
        menuItem,
        menuStep,
        reselectAnchor,
        syncAnchorToChild,
        current: deps.current,
        editorFor: deps.editorFor,
        isDirected: deps.isDirected,
        enqueue: deps.enqueue,
        save: deps.save,
        request: deps.request,
        emit: deps.emit,
        systemZone: deps.systemZone,
        memoryFocus: deps.memoryFocus,
        placeDirectCard: deps.placeDirectCard,
        refreshMemory: deps.refreshMemory,
        focusInMemoryTree: deps.focusInMemoryTree,
        recordUndo: deps.recordUndo,
        refreshAnchors: deps.refreshAnchors,
      },
      event,
      ids,
      section,
    );
  }

  function showPrerequisiteMenu(
    draft: Draft,
    section: 'question' | 'answer',
    from: number,
    to: number,
    event: MouseEvent,
  ): void {
    const menu = menuElement();
    menu.replaceChildren();
    for (const [label, role] of [
      ['添加先修子卡片', 'child'],
      ['添加先修父卡片', 'parent'],
    ] as const) {
      menuStep(
        label,
        () => {
          menu.hidden = true;
          deps.pickPrerequisite(draft, section, from, to, role);
        },
        'prerequisite',
      );
    }
    showMenu(menu, event);
  }

  async function showSelectionAnchorMenu(
    event: MouseEvent,
    section: 'question' | 'answer',
    from: number,
    to: number,
  ): Promise<void> {
    const draft = deps.current();
    if (!draft || from >= to) return;
    cancelReselection();
    const menu = menuElement();
    menu.replaceChildren();
    const view = deps.editorFor(section)?.view;
    appendClipboardMenu(menu, {
      canCut: Boolean(view && !view.state.readOnly),
      canCopy: true,
      canPaste: Boolean(view && !view.state.readOnly),
      onBeforeAction: () => view?.focus(),
    });
    menu.append(document.createElement('hr'));
    const systemOnly = Boolean(deps.systemZone?.());
    menuItem(
      t('添加阅读点'),
      () => deps.editorFor(section)?.addReadingPointAt?.({ sourceFrom: from, sourceTo: to }),
      menu,
    );
    if (!systemOnly && draft.note.kind === 'cloze') {
      menuStep('添加先修卡片', () => showPrerequisiteMenu(draft, section, from, to, event), 'prerequisite');
    }
    menuStep('添加关联卡片', () => showRelatedMenu(draft, section, from, to, event), 'related');
    if (!systemOnly) {
      if (deps.createDirectCard) {
        menuStep('新建直属卡片', () => showCreateDirectMenu(draft, section, from, to, event));
      }
      menuStep('定向直属卡片', () => showDirectTargetMenu(draft, section, from, to, event));
    }
    if (view) appendTextStyleMenu(menu, event, view);
    showMenu(menu, event);
  }

  function showRelatedMenu(
    draft: Draft,
    section: 'question' | 'answer',
    from: number,
    to: number,
    event: MouseEvent,
  ): void {
    const menu = menuElement();
    menu.replaceChildren();
    for (const [label, relation] of [
      ['添加父级关联卡片', 'parent'],
      ['添加同级关联卡片', 'sibling'],
      ['添加子级关联卡片', 'child'],
    ] as const) {
      menuStep(
        label,
        () => {
          menu.hidden = true;
          deps.pickRelatedCard(draft, section, from, to, relation);
        },
        'related',
      );
    }
    showMenu(menu, event);
  }

  function showCreateDirectMenu(
    draft: Draft,
    section: 'question' | 'answer',
    from: number,
    to: number,
    event: MouseEvent,
  ): void {
    const menu = menuElement();
    menu.replaceChildren();
    for (const [label, role, kind] of [
      ['新建直属父主题', 'parent', 'topic'],
      ['新建直属父检测卡', 'parent', 'cloze'],
      ['新建直属父提取卡', 'parent', 'material'],
      ['新建直属子主题', 'child', 'topic'],
      ['新建直属子检测卡', 'child', 'cloze'],
      ['新建直属子提取卡', 'child', 'material'],
    ] as const) {
      menuItem(t(label), () => deps.createDirectCard?.(draft, section, from, to, role, kind), menu, false, label);
    }
    showMenu(menu, event);
  }

  function showDirectTargetMenu(
    draft: Draft,
    section: 'question' | 'answer',
    from: number,
    to: number,
    event: MouseEvent,
  ): void {
    const menu = menuElement();
    menu.replaceChildren();
    const { parentId, folderId } = draft.note;
    const peer = parentId && parentId !== folderId ? '定向直属同级卡片' : '定向直属并列卡片';
    for (const [label, scope] of [
      ['定向直属父卡片', 'parent'],
      [peer, 'sibling'],
      ['定向直属子卡片', 'child'],
    ] as const) {
      menuItem(t(label), () => deps.pickDirectCard(draft, section, from, to, scope), menu, false, label);
    }
    showMenu(menu, event);
  }

  function reselectAnchor(
    draft: Draft,
    section: 'question' | 'answer',
    id: string,
    directed = false,
    prerequisite = false,
  ): void {
    cancelReselection();
    const editor = deps.editorFor(section);
    if (!editor) return;
    const controller = new AbortController(),
      { signal } = controller;
    reselection = controller;
    let began = false;
    editor.view.dom.addEventListener(
      'mousedown',
      (event: MouseEvent) => {
        began = event.button === 0;
      },
      { signal, capture: true },
    );
    window.addEventListener(
      'mouseup',
      (event: MouseEvent) => {
        if (event.button !== 0 || !began) return;
        began = false;
        requestAnimationFrame(() => {
          if (signal.aborted || deps.current() !== draft) return;
          const { from, to } = editor.view.state.selection.main;
          if (from === to) return;
          const start = editor.sourcePosition(from),
            end = editor.sourcePosition(to);
          const source = section === 'answer' ? draft.answer : draft.content;
          if (!source.slice(start, end).trim()) return;
          const menu = menuElement();
          const actions = document.createElement('div');
          actions.className = 'anchor-selection-actions';
          menu.replaceChildren(actions);
          menuItem(
            t('确定'),
            () => {
              cancelReselection();
              void deps.enqueue(async () => {
                if (deps.current() !== draft) return;
                await deps.save();
                if ((section === 'answer' ? draft.answer : draft.content) !== source)
                  throw Error(t('来源正文已改变，请重新选择。'));
                if (directed)
                  await deps.request('setDirectedHighlight', {
                    sourceId: draft.note.id,
                    targetId: id,
                    from: start,
                    to: end,
                    section,
                    revision: draft.note.revision,
                    ...(prerequisite ? { prerequisite: true } : {}),
                  });
                else
                  await deps.request('setAnchor', {
                    id,
                    from: start,
                    to: end,
                    section,
                    sourceId: draft.note.id,
                    sourceRevision: draft.note.revision,
                  });
                await deps.refreshAnchors();
              });
            },
            actions,
          );
          menuItem(t('取消'), cancelReselection, actions);
          showMenu(menu, event);
        });
      },
      { signal, capture: true },
    );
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

    const documents = {
      content: readLegacyDocument(content),
      answer: child.documents?.answer ?? readLegacyDocument(child.answer),
    };
    const { revision } = await deps.request<{ revision: number }>('save', {
      id,
      revision: child.revision,
      content,
      answer: child.answer,
      documents,
    });
    deps.forgetDraft(id);
    deps.recordUndo({
      run: async applied => {
        await deps.save();
        await deps.request('save', {
          id,
          revision,
          content: child.content,
          answer: child.answer,
          documents: child.documents,
        });
        applied();
        deps.forgetDraft(id);
        if (deps.current()?.note.id === id) await deps.open(id, undefined, true);
        await deps.browser.reloadEdit(id);
        await deps.emit({ type: 'counts:invalidated' });
      },
    });
    await deps.browser.reloadEdit(id);
    if (deps.browser.visible()) void deps.browser.refresh();
    await deps.emit({ type: 'counts:invalidated' });
  }

  return { cancelReselection, showAnchorMenu, showRelatedMenu, showSelectionAnchorMenu };
}
