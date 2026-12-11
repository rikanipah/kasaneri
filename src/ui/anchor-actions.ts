import { t } from '../core/i18n';
import { anchorSpans } from '../content/anchors';
import { readLegacyDocument } from '../core/attachment-document';
import type { Anchor, Material } from '../core/model';
import type { Draft } from './draft';
import type { RelationRequest } from '../data/contracts';
import { cardChoiceKind, cardChoiceLabel, cardChoiceRow } from './card-choice';
import { applyMenuTone, markMenuTones, positionMenu as positionContextMenu, type MenuTone } from './context-menu';

/**
 * 锚点相关的右键菜单与交互：高亮上的菜单（重新选择 / 同步至子卡片）、
 * 选中文字后的菜单（新建父/同级/子卡片、作为某张子卡的高亮区域），以及重新框选锚点的过程。
 * 从 ui/app.ts 搬出来的一簇，行为不变；状态与动作都由调用方通过 deps 传入。
 */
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

  isDirected: (id: string) => boolean;

  pickRelatedCard: (
    draft: Draft,
    section: 'question' | 'answer',
    from: number,
    to: number,
    relation: 'parent' | 'sibling' | 'child',
  ) => void;
  pickDirectCard: (
    draft: Draft,
    section: 'question' | 'answer',
    from: number,
    to: number,
    role: 'parent' | 'sibling' | 'child',
  ) => void;
  createDirectCard?: (
    draft: Draft,
    section: 'question' | 'answer',
    from: number,
    to: number,
    role: 'parent' | 'child',
    kind: 'topic' | 'cloze' | 'material',
  ) => void;
  placeDirectCard: (id: string, targetId: string, role: 'parent' | 'sibling' | 'child') => Promise<boolean>;
  pickPrerequisite: (
    draft: Draft,
    section: 'question' | 'answer',
    from: number,
    to: number,
    role: 'parent' | 'child',
  ) => void;

  focusInMemoryTree: (id: string) => void;
  memoryFocus: () => string | null;
  refreshMemory: () => Promise<void>;
  systemZone?: () => boolean;
};

export type AnchorActions = {
  cancelReselection: () => void;
  showAnchorMenu: (
    event: MouseEvent,
    ids: Array<{ id: string; prerequisite: boolean }>,
    section: 'question' | 'answer',
  ) => void;
  showRelatedMenu: (draft: Draft, section: 'question' | 'answer', from: number, to: number, event: MouseEvent) => void;
  showSelectionAnchorMenu: (
    event: MouseEvent,
    section: 'question' | 'answer',
    from: number,
    to: number,
  ) => Promise<void>;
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
    cancelReselection();
    const draft = deps.current();
    const editor = deps.editorFor(section);
    if (!draft || !editor) return;
    const menu = menuElement();
    const actions = ({ id, prerequisite }: { id: string; prerequisite: boolean }) => {
      menu.replaceChildren();
      const directed = prerequisite || deps.isDirected(id);
      menuItem(t('重新选择高亮区域'), () => reselectAnchor(draft, section, id, directed, prerequisite));
      if (!prerequisite)
        menuStep('转为关联卡片', () => {
          menu.replaceChildren();
          for (const [label, relation] of [
            ['转为关联父卡', 'parent'],
            ['转为关联同级卡', 'sibling'],
            ['转为关联子卡', 'child'],
          ] as const) {
            menuItem(
              t(label),
              () =>
                void deps.enqueue(async () => {
                  if (deps.current() !== draft) return;
                  await deps.save();
                  const changed = await deps.request<boolean>('convertHighlight', {
                    sourceId: draft.note.id,
                    targetId: id,
                    section,
                    revision: draft.note.revision,
                    relation,
                    directed,
                  });
                  if (!changed) return;
                  await Promise.all([deps.refreshAnchors(), deps.refreshRelations(), deps.refreshCounts()]);
                }),
              menu,
              false,
              label,
            );
          }
          showMenu(menu, event);
        });
      const systemOnly = Boolean(deps.systemZone?.());
      if (!directed && !systemOnly)
        menuItem(t('同步至子卡片'), () => void deps.enqueue(() => syncAnchorToChild(draft, id)));
      for (const [label, kind, tone] of [
        ['加入关联树关联', 'related', 'related'],
        ['加入关联树先修', 'prerequisite', 'prerequisite'],
        ['加入关联树直属', 'memory', 'neutral'],
      ] as const) {
        if (systemOnly && kind !== 'related') continue;
        menuStep(
          label,
          () => {
            menu.replaceChildren();
            for (const [direction, role] of [
              ['父级', 'parent'],
              ['同级', 'sibling'],
              ['子级', 'child'],
            ] as const) {
              if (kind === 'prerequisite' && role === 'sibling') continue;
              menuItem(
                t(direction),
                () =>
                  void deps.enqueue(async () => {
                    if (deps.current() !== draft) return;
                    const focusId = deps.memoryFocus();
                    if (!focusId || focusId === id) throw Error(t('请选择另一张卡片。'));
                    await deps.save();
                    if (kind === 'memory') {
                      await deps.placeDirectCard(id, focusId, role);
                      return;
                    }
                    const request: RelationRequest = deps.request;
                    const changed = await request('addHighlightMemoryRelation', {
                      sourceId: draft.note.id,
                      focusId,
                      targetId: id,
                      section,
                      kind,
                      role,
                    });
                    if (changed) await deps.refreshMemory();
                  }),
              );
            }
            showMenu(menu, event);
          },
          tone,
        );
      }

      menuItem(t('在关联树聚焦'), () => deps.focusInMemoryTree(id));

      menuItem(
        t('删除高亮'),
        () =>
          void deps.enqueue(async () => {
            await deps.save();
            const existing = (
              await deps.request<Array<{ id: string; anchor: Anchor }>>('anchors', { id: draft.note.id })
            ).find(
              item =>
                item.id === id &&
                (item.anchor.section ?? 'question') === section &&
                (prerequisite
                  ? item.anchor.highlight === 'prerequisite'
                  : directed
                    ? item.anchor.highlight === 'related'
                    : item.anchor.highlight !== 'prerequisite' && item.anchor.highlight !== 'related'),
            )?.anchor;
            await deps.request(
              'removeHighlight',
              directed ? { id, sourceId: draft.note.id, ...(prerequisite ? { prerequisite: true } : {}) } : { id },
            );
            if (existing) {
              const start = existing.start ?? 0;
              deps.recordUndo({
                run: async applied => {
                  await deps.save();
                  const range = {
                    from: start,
                    to: start + existing.quote.length,
                    section: existing.section ?? 'question',
                  };
                  if (directed)
                    await deps.request('setDirectedHighlight', {
                      ...range,
                      sourceId: draft.note.id,
                      targetId: id,
                      revision: draft.note.revision,
                      ...(prerequisite ? { prerequisite: true } : {}),
                    });
                  else
                    await deps.request('setAnchor', {
                      ...range,
                      id,
                      sourceId: draft.note.id,
                      sourceRevision: draft.note.revision,
                    });
                  applied();
                  await deps.refreshAnchors();
                },
              });
            }
            await deps.refreshAnchors();
          }),
        menu,
        true,
      );
      showMenu(menu, event);
    };

    const showCardList = (list: Array<{ id: string; prerequisite: boolean }>) => {
      menu.replaceChildren();
      for (const [index, hit] of list.entries()) {
        const { id, prerequisite } = hit;
        if (index) menu.append(document.createElement('hr'));
        const row = cardChoiceRow(prerequisite ? 'prerequisite' : deps.isDirected(id) ? 'related' : 'topic', '…');
        row.button.onclick = () => actions(hit);
        menu.append(row.button);
        void deps
          .request<Material | null>('get', { id })
          .then(child => {
            if (!child || !row.button.isConnected) return;
            row.setKind(prerequisite ? 'prerequisite' : cardChoiceKind(child, deps.isDirected(id)));
            row.setLabel(cardChoiceLabel(child));
            showMenu(menu, event);
          })
          .catch(() => {});
      }
      showMenu(menu, event);
    };

    if (ids.length === 1) {
      actions(ids[0]);
      return;
    }
    showCardList(ids);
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
    const systemOnly = Boolean(deps.systemZone?.());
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
    if (deps.browser.hasUnsavedEdit(id, child.content, child.answer))
      throw Error(t('请先保存并关闭这张卡片的独立编辑窗口。'));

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
        await deps.refreshCounts();
      },
    });
    await deps.browser.reloadEdit(id);
    if (deps.browser.visible()) void deps.browser.refresh();
    await deps.refreshCounts();
  }

  return { cancelReselection, showAnchorMenu, showRelatedMenu, showSelectionAnchorMenu };
}
