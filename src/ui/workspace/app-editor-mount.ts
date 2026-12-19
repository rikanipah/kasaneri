/** 工作区编辑器挂载、模式切换、高亮控制与阅读定位。 */
import { t } from '../../core/i18n';
import type {
  Anchor,
  BridgeRequest,
  HighlightKey,
  HighlightVisibility,
  Material,
  OpenedCard,
  TreeNode,
} from '../../core/model';
import { effectiveHighlightVisibility, toggleHighlightVisibility } from '../../core/settings';
import type { EditorMode } from '../editor';
import { normalizeStoredReadingPoints } from '../editor';
import { normalizeCardViewState, resolveOpenViewPosition } from './view-state';
import type { WorkspaceEditor } from './workspace-editor';
import type { StudySession, CardFlags } from './session';
import type { Configuration } from '../preferences';
import type { AskFn } from '../primitives';
import { applyViewsFontSize } from './workspace-chrome';
import { clearBreadcrumbs } from './workspace-view';

export interface EditorMountDeps {
  mode: string;
  services: {
    el: <T extends HTMLElement = HTMLElement>(id: string) => T;
    request: BridgeRequest;
    save: () => Promise<void>;
    ask: AskFn;
    message: (text: string) => void;
  };
  editor: {
    workspaceEditor: WorkspaceEditor;
    session: StudySession;
    outline: { refresh: () => void };
    cancelReselection: () => void;
    navHistory: { record: (id: string, previousId?: string) => void };
  };
  views: {
    refreshSavedBranch: (next: string) => Promise<void>;
    tree: () => {
      host: HTMLElement;
      selectedNode: () => TreeNode | null;
      selectNode: (id: string) => void;
      reveal: (id: string) => Promise<void>;
    };
    browser: () => { markActive: (id: string, folderId: string | null) => void };
    relationsPanel: () => {
      focusCard: (id: string, reveal?: boolean) => void;
      show: (id: string | null) => Promise<void>;
    };
    zoneTriage: () => { syncCard: (id: string) => void } | null;
    cardTags: () => { refreshIfOpen: () => void };
  };
  state: {
    cardFlags: Map<string, CardFlags>;
    anchorCache: Map<string, Anchor[]>;
    getConfiguration: () => Configuration;
    getHighlights: () => HighlightVisibility;
    setHighlights: (next: HighlightVisibility) => void;
    setActiveFolderId: (id: string | null) => void;
    setOpenedReadingPosition: (pos: { id: string; position: number } | null) => void;
    getFontSize: () => number;
    setFontSize: (size: number) => void;
  };
  actions: {
    applyCardBadge: () => void;
    renderBreadcrumbs: (note: Material) => Promise<void>;
    refreshRelations: () => Promise<void>;
    selectSource: (source: Anchor) => void;
    saveName: (node: TreeNode, title: string) => Promise<void>;
    hideStudyMenu: () => void;
  };
}

const editorModes = {
  live: { label: '实时编辑', next: 'source' },
  source: { label: '源码模式', next: 'reading' },
  reading: { label: '浏览模式', next: 'live' },
} as const;

export function createEditorMounter(groupedDeps: EditorMountDeps) {
  const deps = {
    mode: groupedDeps.mode,
    ...groupedDeps.services,
    ...groupedDeps.editor,
    ...groupedDeps.views,
    ...groupedDeps.state,
    ...groupedDeps.actions,
  };
  const { el: $, workspaceEditor, session, outline, navHistory } = deps;
  const editorModeButton = $<HTMLButtonElement>('editor-mode');
  let editorMode: EditorMode = 'live';
  const focusedTableCell = () => $('workspace').querySelector<HTMLElement>('.md-cell-input:focus');
  const commitFocusedTableCell = () => {
    const cell = focusedTableCell();
    // 先于 blur 和窗口冻结检查，否则浏览器会直接提交候选拼音。
    if (cell?.hasAttribute('data-composing')) {
      deps.message(t('请先确认或取消表格中正在输入的文字，再重试。'));
      return false;
    }
    cell?.blur();
    return true;
  };

  function setEditorMode(mode: EditorMode) {
    if (!commitFocusedTableCell()) return;
    editorMode = mode;
    editorModeButton.textContent = t(editorModes[mode].label);
    workspaceEditor.editors?.question.setMode(mode);
    workspaceEditor.editors?.answer?.setMode(mode);
    const menuItem = document.getElementById('menu-editor-mode');
    if (menuItem) menuItem.textContent = t(editorModes[mode].label);
  }
  editorModeButton.onclick = () => setEditorMode(editorModes[editorMode].next);

  function applyCompactStudyTools() {
    const narrow = innerWidth < 1200;
    document.body.classList.toggle('compact-study-tools', narrow);
    for (const id of ['menu-editor-mode', 'menu-priority'] as const) {
      const item = document.getElementById(id) as HTMLButtonElement | null;
      if (item) item.hidden = !narrow;
    }
  }
  window.addEventListener('resize', applyCompactStudyTools);
  applyCompactStudyTools();
  $<HTMLButtonElement>('menu-editor-mode')?.addEventListener('click', () => {
    deps.hideStudyMenu();
    setEditorMode(editorModes[editorMode].next);
  });
  $<HTMLButtonElement>('menu-priority')?.addEventListener('click', () => {
    deps.hideStudyMenu();
    $('study-priority').click();
  });

  let returnCardId: string | null = null;
  const returnCardButton = (() => {
    const host = document.createElement('div');
    host.id = 'return-default-card';
    host.hidden = true;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'study-action primary';
    button.onclick = () => {
      const id = returnCardId;
      setReturnCard(null);
      if (id) void open(id);
    };
    host.append(button);
    document.body.append(host);
    return { host, button };
  })();

  function setReturnCard(id: string | null) {
    returnCardId = id;
    returnCardButton.button.textContent = t('返回默认卡片');
    returnCardButton.host.hidden = !id;
  }

  function effectiveHighlights(raw: HighlightVisibility): HighlightVisibility {
    return effectiveHighlightVisibility(raw, deps.mode === 'system');
  }

  function toggleHighlightKey(key: 'all' | HighlightKey): void {
    if (!workspaceEditor.current) return;
    const next = toggleHighlightVisibility(deps.getHighlights(), deps.mode === 'system', key);
    deps.setHighlights(next);
    const visible = effectiveHighlights(next);
    workspaceEditor.editors?.question.setHighlights(visible);
    workspaceEditor.editors?.answer?.setHighlights(visible);
    session.renderControls();
    void deps.request('settingSet', { key: 'highlights:' + workspaceEditor.current.note.id, value: next });
  }

  async function mountEditor(
    opened: OpenedCard,
    source: Anchor | undefined,
    treeScroll: 'center' | 'preserve' | 'selected',
    reopenPosition = 0,
  ): Promise<void> {
    const note = opened.note;
    const { id } = note;
    const previousId = workspaceEditor.current?.note.id;
    const storedPoints = normalizeStoredReadingPoints(opened.readingPoints);
    const { anchors, highlights: nextHighlights } = workspaceEditor.mount(opened, {
      mode: editorMode,
      audioAutoplay: !!deps.getConfiguration().settings.audioAutoplay,
      presentation: draft => session.presentationFor(draft),
      effectiveHighlights,
      readingPoints: storedPoints,
    });
    outline.refresh();
    deps.cancelReselection();
    navHistory.record(id, previousId);
    const tree = deps.tree();
    await deps.refreshSavedBranch(id);
    if (treeScroll !== 'selected' || tree.selectedNode()?.id === id) deps.setActiveFolderId(note.folderId);
    const legacyPosition = Number(opened.flags?.readingPosition || 0);
    const restorePosition = source
      ? 0
      : reopenPosition > 0
        ? reopenPosition
        : resolveOpenViewPosition({
            stored: normalizeCardViewState(opened.viewState),
            legacyReadingPosition: legacyPosition,
          });
    deps.setOpenedReadingPosition({ id, position: restorePosition });
    if (session.editing && session.study?.item?.id !== id) session.editing = false;
    if (opened.flags) deps.cardFlags.set(id, opened.flags as CardFlags);
    deps.anchorCache.set(id, anchors);
    deps.setHighlights(nextHighlights);
    deps.applyCardBadge();
    await deps.renderBreadcrumbs(note);
    void deps.refreshRelations();
    if (treeScroll === 'preserve') tree.selectNode(id);
    else if (treeScroll === 'center') await tree.reveal(id);
    deps.browser().markActive(note.id, note.folderId);
    deps.zoneTriage()?.syncCard(note.id);
    session.applyPresentation();
    deps.message('');
    if (source) deps.selectSource(source);
    else if (restorePosition > 0) scrollEditorTo(restorePosition);
    deps.cardTags().refreshIfOpen();
  }

  let openingCards = 0;
  let workspaceWasInert = false;
  async function open(
    id: string,
    source?: Anchor,
    force = false,
    treeScroll: 'center' | 'preserve' | 'selected' = 'center',
  ): Promise<void> {
    if (returnCardId && id === returnCardId) setReturnCard(null);
    const previousId = workspaceEditor.current?.note.id;
    const reopenPosition = previousId === id ? workspaceEditor.readingPosition() : 0;
    const tree = deps.tree();
    if (workspaceEditor.current?.note.id === id && !force) {
      await deps.save();
      if (session.editing && session.study?.item?.id !== id) session.editing = false;
      if (treeScroll === 'preserve') tree.selectNode(id);
      else if (treeScroll === 'center' && tree.selectedNode()?.id !== id) await tree.reveal(id);
      deps.browser().markActive(id, workspaceEditor.current.note.folderId);
      deps.zoneTriage()?.syncCard(id);
      if (source) deps.selectSource(source);
      deps.relationsPanel().focusCard(id, false);
      return;
    }
    const workspace = $('workspace');
    if (openingCards++ === 0) workspaceWasInert = workspace.inert;
    workspace.inert = true;
    try {
      await deps.save();
      const opened = await window.reading.readEditorCard('workspace', id);
      if (opened?.note && opened.note.kind !== 'folder') await mountEditor(opened, source, treeScroll, reopenPosition);
    } catch (error) {
      if (treeScroll === 'selected' && workspaceEditor.current && tree.selectedNode()?.id === id) {
        tree.selectNode(workspaceEditor.current.note.id);
      }
      throw error;
    } finally {
      if (--openingCards === 0) workspace.inert = workspaceWasInert;
      window.reading.setEditorCard('workspace', workspaceEditor.current?.note.id ?? null);
    }
  }

  function focusedEditor() {
    if (workspaceEditor.editors?.answer?.view.hasFocus)
      return { editor: workspaceEditor.editors.answer, section: 'answer' as const };
    if (workspaceEditor.editors?.question.view.hasFocus)
      return { editor: workspaceEditor.editors.question, section: 'question' as const };
    return null;
  }

  function currentReadingPosition(): number {
    return workspaceEditor.readingPosition();
  }

  function scrollEditorTo(position: number) {
    const editor = workspaceEditor.editors?.question;
    if (!editor) return;
    const view = editor.view;
    try {
      const target = Math.max(0, Math.min(editor.editorPosition(position), view.state.doc.length));
      const line = view.lineBlockAt(target);
      view.scrollDOM.scrollTop = Math.max(0, line.top - 40);
    } catch {}
  }

  async function rename(node: TreeNode): Promise<void> {
    if (!focusedEditor()) {
      const treeHost = deps.tree().host;
      const destination = treeHost.getClientRects().length ? treeHost : $('editor-stack');
      destination.focus({ preventScroll: true });
    }
    const title = await deps.ask(t('修改显示名'), node.title);
    if (!title) return;
    await deps.saveName(node, title);
  }

  function emptyWorkspace(text: string) {
    deps.cancelReselection();
    workspaceEditor.clear();
    outline.refresh();
    void deps.relationsPanel().show(null);
    window.reading.setEditorCard('workspace', null);
    $('workspace').replaceChildren();
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = text;
    $('workspace').append(empty);
    clearBreadcrumbs();
    session.renderControls();
  }

  function applyEditorFontSize(size: number, origin?: MouseEvent) {
    const views = [workspaceEditor.editors?.question, workspaceEditor.editors?.answer].flatMap(editor =>
      editor ? [editor.view] : [],
    );
    deps.setFontSize(size);
    applyViewsFontSize(views, size, origin);
  }

  return {
    editorModeButton,
    getEditorMode: () => editorMode,
    setEditorMode,
    focusedTableCell,
    commitFocusedTableCell,
    setReturnCard,
    open,
    toggleHighlightKey,
    focusedEditor,
    currentReadingPosition,
    scrollEditorTo,
    rename,
    emptyWorkspace,
    applyEditorFontSize,
  };
}
