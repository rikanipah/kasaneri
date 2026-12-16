/** 侧边目录控件、偏好设置、卡片菜单与学习视图刷新装配。 */
import { t } from '../../core/i18n';
import type { ReadingFolderCounts } from '../../core/action-contracts-study';
import type { Anchor, BridgeRequest, FolderCounts, StudyRequest, TreeNode } from '../../core/model';
import type { DirectoryTree } from '../trees';
import { mountHScroll } from '../trees';
import { mountTreeSplitter } from '../trees';
import { bindTreeSearch, updateTreeFilters, updateTreeToggle, type TreeType } from '../trees';
import { setIcon, type IconName } from '../primitives';
import { askReschedule, saveConfiguration, saveDeckConfiguration } from './reschedule-dialog';
import { mountCardMenus } from './card-menus';
import { PreferencesDialog, type Configuration, type PreferenceTab } from '../preferences';
import { renderStudyCounts } from '../primitives';
import { applyDirectoryButton } from '../trees';
import { applyCustomCss } from './workspace-chrome';
import type { WorkspaceEditor } from './workspace-editor';
import type { StudySession, CardFlags } from './session';
import type { StatisticsDialog } from '../statistics';
import type { UndoEntry } from '../primitives';
import type { CardBrowser } from '../browser';

type CardMenuDeps = Parameters<typeof mountCardMenus>[0];

export interface DirectoryControlsDeps {
  services: {
    el: <T extends HTMLElement = HTMLElement>(id: string) => T;
    request: BridgeRequest;
    enqueue: (action: () => Promise<void>) => Promise<void>;
    message: (text: string) => void;
  };
  tree: {
    tree: DirectoryTree;
    directoryPane: HTMLDetailsElement;
    directoryToggle: HTMLButtonElement;
    zoneSearch?: (query: string) => Promise<TreeNode[]>;
  };
  navigation: {
    soloBrowser: boolean;
    open: (id: string) => Promise<void>;
    openMemoryCard: (id: string) => void;
  };
}

export function initShellChrome(mode: string, $: <T extends HTMLElement = HTMLElement>(id: string) => T): void {
  const icons: Record<string, IconName> = {
    'toggle-directory': 'panel-right-close',
    'return-todo': 'corner-up-left',
    'toggle-review': mode === 'main' ? 'graduation-cap' : 'play',
    'toggle-reading': 'book-open',
    'open-diary': 'calendar-days',
    'open-system': 'layers',
    'open-browser': 'panels-top-left',
    'new-window': 'copy',
    'open-add-card': 'square-plus',
    'open-shortcuts': 'keyboard',
    'open-settings': 'settings',
    'toggle-outline': 'outline',
    minimize: 'minus',
    maximize: 'maximize-2',
    close: 'x',
  };
  for (const [id, name] of Object.entries(icons)) setIcon($(id), name);
  for (const button of document.querySelectorAll<HTMLElement>('button,summary')) button.tabIndex = -1;
  document.addEventListener('focusin', event => {
    const target = event.target as HTMLElement | null;
    if (target?.matches('button,summary') && !target.closest('.reschedule-preview')) {
      target.tabIndex = -1;
      target.blur();
    }
  });
  document.addEventListener(
    'mousedown',
    event => {
      const target = event.target as HTMLElement | null;
      // 切卡的 click 之前失焦会让 Chromium 把候选拼音提交。保留焦点，让保存检查提示确认或取消。
      const active = document.activeElement;
      if (active?.matches('.md-cell-input[data-composing]') && target && !active.contains(target)) {
        if (target.closest('#tree .tree-row')) event.preventDefault();
        if (target.closest('.cm-editor')) {
          event.preventDefault();
          event.stopPropagation();
        }
      }
      if (target && target.closest('button,summary') && !target.closest('#tree .tree-row, .reschedule-preview'))
        event.preventDefault();
    },
    true,
  );
}

export function bindDirectoryControls(groupedDeps: DirectoryControlsDeps): HTMLElement {
  const deps = { ...groupedDeps.services, ...groupedDeps.tree, ...groupedDeps.navigation };
  const { el: $, tree, directoryPane, directoryToggle } = deps;
  // 右键菜单和目录搜索会主动移动焦点，不能只拦截 mousedown。
  const guardComposition = (event: Event) => {
    if (!document.activeElement?.matches('.md-cell-input[data-composing]')) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (event.type === 'beforetoggle') {
      if (!target.matches('.tree-search') || (event as ToggleEvent).newState !== 'open') return;
    } else if (!target.closest('.cm-editor')) return;
    event.preventDefault();
    event.stopPropagation();
    deps.message(t('请先确认或取消表格中正在输入的文字，再重试。'));
  };
  document.addEventListener('contextmenu', guardComposition, true);
  document.addEventListener('beforetoggle', guardComposition, true);
  $('directory-heading-space').onclick = event => {
    event.preventDefault();
    tree.clearSelection();
  };
  directoryToggle.onclick = event => {
    event.preventDefault();
    const expand = !directoryPane.open || !tree.hasExpandedBranches();
    directoryToggle.disabled = true;
    void deps.enqueue(async () => {
      try {
        if (expand) {
          directoryPane.open = true;
          await tree.expandAll();
        } else {
          tree.collapseAll();
        }
      } finally {
        directoryToggle.disabled = false;
      }
    });
  };
  directoryPane.addEventListener('toggle', () =>
    updateTreeToggle(directoryToggle, directoryPane.open && tree.hasExpandedBranches()),
  );

  for (const button of document.querySelectorAll<HTMLElement>('.tree-search-button')) setIcon(button, 'search');
  const searchTreeCards = (query: string) => deps.request<TreeNode[]>('search', { query });
  const openTreeSearchResult = (id: string) => void deps.enqueue(() => deps.open(id));
  bindTreeSearch($('directory-search'), deps.zoneSearch ?? searchTreeCards, openTreeSearchResult, deps.message);
  bindTreeSearch(
    $('memory-search'),
    searchTreeCards,
    id => (deps.soloBrowser ? deps.openMemoryCard(id) : openTreeSearchResult(id)),
    deps.message,
  );

  const directoryPanel = $('directory-pane');
  mountTreeSplitter($('tree-divider'), directoryPanel);
  mountHScroll($('tree'), $('directory-hscroll'));
  const relationPanel = document.querySelector<HTMLElement>('.relation-panel');
  if (relationPanel) mountHScroll(relationPanel, $('memory-hscroll'));
  return directoryPanel;
}

export interface AppPanelsDeps {
  flags: {
    zone: 'review' | 'system' | null;
    soloBrowser: boolean;
    soloCard: string | null;
    soloWindow: boolean;
    hasZoneTree: boolean;
    zoneCounts?: () => Promise<Record<string, FolderCounts>>;
  };
  services: {
    el: <T extends HTMLElement = HTMLElement>(id: string) => T;
    request: BridgeRequest;
    studyRequest: StudyRequest;
    enqueue: (action: () => Promise<void>) => Promise<void>;
    save: () => Promise<void>;
    message: (text: string) => void;
    recordUndo: (entry: UndoEntry) => void;
  };
  views: {
    workspaceEditor: WorkspaceEditor;
    session: StudySession;
    tree: DirectoryTree;
    browser: () => CardBrowser;
    outline: { setVisible: (visible: boolean) => void };
    relationsPanel: CardMenuDeps['views']['relationsPanel'];
    statistics: StatisticsDialog;
    cardTags: { refreshIfOpen: () => void };
  };
  state: {
    getConfiguration: () => Configuration;
    setConfiguration: (next: Configuration) => void;
    getDirectoryCollapsed: () => boolean;
    setDirectoryCollapsed: (next: boolean) => void;
    getDirectoryTypes: () => TreeType[];
    applyEditorFontSize: (size: number, origin?: MouseEvent) => void;
    patchCardFlags: (id: string, patch: CardFlags) => void;
    applyCardBadge: () => void;
  };
  actions: {
    open: (
      id: string,
      source?: Anchor,
      force?: boolean,
      treeScroll?: 'center' | 'preserve' | 'selected',
    ) => Promise<void>;
    setReturnCard: (id: string | null) => void;
    openCardInfo: (id: string) => Promise<void>;
    pickDirectCard: CardMenuDeps['state']['pickDirectCard'];
    refreshAfterLink: CardMenuDeps['refresh']['afterLink'];
    refreshOcclusionViews: CardMenuDeps['refresh']['occlusionViews'];
    refreshZoneTree: () => Promise<void>;
    refreshRelations: () => Promise<void>;
  };
}

export function createAppPanels(groupedDeps: AppPanelsDeps) {
  const deps = {
    ...groupedDeps.flags,
    ...groupedDeps.services,
    ...groupedDeps.views,
    ...groupedDeps.state,
    ...groupedDeps.actions,
  };
  const { el: $, workspaceEditor, session, tree } = deps;

  function applyConfiguration() {
    const { fontFamily, letterSpacing, fontSize } = deps.getConfiguration().settings;
    const style = document.documentElement.style;
    if (fontFamily) style.setProperty('--reading-font', '"' + CSS.escape(fontFamily) + '", var(--font-text)');
    else style.removeProperty('--reading-font');
    if (letterSpacing) style.setProperty('--reading-spacing', letterSpacing + 'px');
    else style.removeProperty('--reading-spacing');
    deps.applyEditorFontSize(fontSize);
    document.documentElement.dataset.theme = 'dark';
    applyCustomCss(deps.getConfiguration().settings.customCss);
  }

  function applyDirectory() {
    deps.outline.setVisible(!deps.soloWindow && !deps.soloCard && !deps.browser().visible);
    document.body.classList.toggle('directory-collapsed', deps.getDirectoryCollapsed());
    applyDirectoryButton(deps.zone, deps.getDirectoryCollapsed() || deps.browser().visible);
  }

  function toggleDirectory() {
    if (deps.browser().visible) {
      void deps
        .browser()
        .close()
        .then(() => {
          deps.setDirectoryCollapsed(false);
          applyDirectory();
          void deps.request('settingSet', { key: 'directoryCollapsed', value: false });
        });
      return;
    }
    const next = !deps.getDirectoryCollapsed();
    deps.setDirectoryCollapsed(next);
    applyDirectory();
    void deps.request('settingSet', { key: 'directoryCollapsed', value: next });
  }

  function applyDirectoryTypes() {
    updateTreeFilters($('directory-filters'), deps.getDirectoryTypes());
  }

  let countsVersion = 0;
  async function refreshCounts() {
    const version = ++countsVersion;
    const study = session.study;
    const { folders, readingDue } =
      !deps.zoneCounts && study?.mode === 'reading'
        ? await deps.request<ReadingFolderCounts>('folderCounts', { readingFolderId: study.folderId })
        : {
            folders: await (deps.zoneCounts
              ? deps.zoneCounts()
              : deps.request<Record<string, FolderCounts>>('folderCounts')),
            readingDue: undefined,
          };
    // 旁路编辑只同步计数。迟到的旧请求不能覆盖后续保存、切卡或切库后的快照。
    if (version !== countsVersion || session.study !== study) return;
    if (study && readingDue !== undefined) study.counts.readingDue = readingDue;
    tree.setCounts(folders);
    renderStudyCounts(study, session.answerShown);
  }

  async function refreshPrerequisiteQueues() {
    await deps.refreshRelations();
    if (session.study) {
      const previous = session.study.item?.id;
      const next = await session.refreshSnapshot();
      if (!next) {
        session.applyPresentation();
        return;
      }
      if (
        previous !== next.item?.id &&
        (!workspaceEditor.current ||
          workspaceEditor.current.note.id === previous ||
          workspaceEditor.current.note.id === next.item?.id)
      ) {
        await session.present();
        return;
      }
      session.applyPresentation();
    }
    await refreshCounts();
  }

  async function refreshStudyView(settings: boolean) {
    if (settings) {
      deps.setConfiguration(await deps.studyRequest('configGet'));
      applyConfiguration();
    }
    if (session.study) {
      const previous = session.study;
      const next = await deps.studyRequest('reviewRefresh', { sessionId: previous.sessionId });
      if (next) {
        session.study = next;
        if (next.item?.id !== previous.item?.id || next.item?.token !== previous.item?.token) {
          await deps.save();
          await session.present();
        } else {
          session.applyPresentation();
        }
      }
    }
    const id = workspaceEditor.current?.note.id;
    if (id) {
      const flags = await deps.studyRequest('nodeStudy', { id });
      if (flags) deps.patchCardFlags(id, flags);
      deps.applyCardBadge();
    }
    await refreshCounts();
    await deps.refreshRelations();
    await deps.statistics.refreshCard();
    deps.cardTags.refreshIfOpen();
    if (deps.browser().visible) void deps.browser().refresh();
  }

  const preferences = new PreferencesDialog(
    async (draft, node, priority) => {
      const result = await saveConfiguration(deps.studyRequest, {
        settings: draft.settings,
        shortcuts: draft.shortcuts,
      });
      if (!result) return null;
      const reordered = node && (await session.setPriority(node, priority));
      deps.setConfiguration(result);
      applyConfiguration();
      if (!reordered) {
        await refreshCounts();
        await session.refreshAfterSettings();
      }
      return result;
    },
    async (folderId, overrides) => {
      await deps.save();
      const result = await saveDeckConfiguration(deps.studyRequest, { folderId, overrides });
      if (!result) return null;
      await refreshCounts();
      await session.refreshAfterSettings();
      return result;
    },
    nodeId => void window.reading.openBrowserWindow('conflict', nodeId).catch(() => {}),
    deps.save,
    (summary, details) => askReschedule(deps.studyRequest, summary, details),
    async () => {
      await refreshStudyView(true);
      return deps.getConfiguration();
    },
  );

  async function openPreferences(tab: PreferenceTab | 'settings') {
    await deps.enqueue(deps.save);
    preferences.open(
      tab === 'settings' ? 'general' : tab,
      deps.getConfiguration(),
      tree.selectedNode() || workspaceEditor.current?.note || null,
    );
  }

  async function openDeckSettings(folderId: string, zoneNode: TreeNode) {
    await deps.enqueue(deps.save);
    const deck = await deps.studyRequest('deckConfig', { folderId });
    preferences.openDeck(deck, deps.getConfiguration(), zoneNode);
  }

  const cardMenus = mountCardMenus({
    services: {
      request: deps.request,
      enqueue: deps.enqueue,
      save: deps.save,
      message: deps.message,
      recordUndo: deps.recordUndo,
    },
    state: {
      currentDraft: () => workspaceEditor.current,
      pickDirectCard: deps.pickDirectCard,
      cancelPrerequisite: (targetId, direction, focusId) => {
        const current = focusId ?? workspaceEditor.current?.note.id;
        if (!current) return;
        void deps.enqueue(async () => {
          const [id, prerequisiteId] = direction === 'requires' ? [current, targetId] : [targetId, current];
          await deps.studyRequest('setPrerequisite', { id, prerequisiteId, mode: 'ignore', expected: 'require' });
          await deps.refreshAfterLink('memory');
        });
      },
      openCardInfo: deps.openCardInfo,
      openWorkspace: id => {
        if (deps.soloBrowser) {
          void window.reading.focusTodoCard(id);
          return;
        }
        const previous = workspaceEditor.current?.note.id ?? null;
        void deps.open(id);
        if (previous && previous !== id) deps.setReturnCard(previous);
      },
    },
    views: {
      browser: {
        get visible() {
          return deps.browser().visible;
        },
        hasUnsavedEdit: (id, content, answer) => deps.browser().hasUnsavedEdit(id, content, answer),
        reloadEdit: id => deps.browser().reloadEdit(id),
        refresh: () => void deps.browser().refresh(),
      },
      tree: { refresh: (ids, extra) => tree.refresh(ids, extra), reveal: id => tree.reveal(id) },
      relationsPanel: {
        openPicker: (id, kind, onPick, scope) => deps.relationsPanel.openPicker(id, kind, onPick, scope),
      },
    },
    refresh: {
      afterLink: deps.refreshAfterLink,
      cardKinds: async changed => {
        const current = workspaceEditor.current?.note.id;
        for (const card of changed) workspaceEditor.forgetDraft(card.id);
        if (deps.hasZoneTree) await deps.refreshZoneTree();
        else await tree.refresh(changed.map(card => card.parentId));
        if (current && changed.some(card => card.id === current)) await deps.open(current, undefined, true, 'preserve');
        await deps.refreshAfterLink('memory');
        await refreshCounts();
        if (deps.browser().visible) void deps.browser().refresh();
      },
      occlusionViews: deps.refreshOcclusionViews,
    },
  });

  return {
    applyConfiguration,
    applyDirectory,
    toggleDirectory,
    applyDirectoryTypes,
    refreshCounts,
    refreshPrerequisiteQueues,
    refreshStudyView,
    openPreferences,
    openDeckSettings,
    cardMenus,
  };
}
