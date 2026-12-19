/** 渲染进程启动初始化、学习栏按钮绑定与周期计数刷新。 */
import { t } from '../../core/i18n';
import type { ActionName, Anchor, HighlightKey, Material, StudyRequest, TreeNode } from '../../core/model';
import type { AskFn } from '../primitives';
import type { CardBrowser } from '../browser';
import { mountSoloWindow, type WindowFlags } from './card-window';
import { mountGraphWindow } from '../graph';
import { loadContextMenus } from '../preferences';
import type { Configuration } from '../preferences';
import type { StudySession } from './session';
import { StatisticsDialog } from '../statistics';
import type { DirectoryTree } from '../trees';
import { bindTreeFilters, type TreeType } from '../trees';
import { bindFilterPopoverBackdrop } from './workspace-chrome';
import type { WorkspaceEditor } from './workspace-editor';

export interface AppBootDeps {
  flags: {
    windowFlags: WindowFlags;
    zone: 'review' | 'system' | null;
    hasZoneTree: boolean;
    soloCard: string | null;
    soloWindow: boolean;
  };
  services: {
    el: <T extends HTMLElement>(id: string) => T;
    request: <T = unknown>(action: ActionName, payload?: unknown) => Promise<T>;
    studyRequest: StudyRequest;
    enqueue: (action: () => Promise<void>) => Promise<void>;
    ask: AskFn;
    message: (text: string) => void;
  };
  views: {
    workspaceEditor: WorkspaceEditor;
    session: StudySession;
    tree: DirectoryTree;
    browser: CardBrowser;
  };
  state: {
    setConfiguration: (config: Configuration) => void;
    applyConfiguration: () => void;
    getConfiguration: () => Configuration;
    applyEditorFontSize: (size: number, origin?: MouseEvent) => void;
    getFontSize: () => number;
  };
  directory: {
    setDirectoryCollapsed: (collapsed: boolean) => void;
    applyDirectory: () => void;
    getDirectoryTypes: () => TreeType[];
    setDirectoryTypes: (types: TreeType[]) => void;
    applyDirectoryTypes: () => void;
    setActiveFolderId: (id: string | null) => void;
  };
  actions: {
    open: (
      id: string,
      source?: Anchor,
      force?: boolean,
      treeScroll?: 'center' | 'preserve' | 'selected',
    ) => Promise<void>;
    emptyWorkspace: (text: string) => void;
    refreshCounts: () => Promise<void>;
    undoLatest: () => void;
    hideStudyMenu: () => void;
    toggleHighlightKey: (key: 'all' | HighlightKey) => void;
  };
}

export function bindAppChromeAndBoot(groupedDeps: AppBootDeps): void {
  const deps = {
    ...groupedDeps.flags,
    ...groupedDeps.services,
    ...groupedDeps.views,
    ...groupedDeps.state,
    ...groupedDeps.directory,
    ...groupedDeps.actions,
  };
  const $ = deps.el;

  document.addEventListener('keydown', event => {
    if (event.key === 'Control' || event.key === 'Meta') document.body.classList.add('ctrl-down');
  });
  document.addEventListener('keyup', event => {
    if (event.key === 'Control' || event.key === 'Meta') document.body.classList.remove('ctrl-down');
  });
  window.addEventListener('blur', () => document.body.classList.remove('ctrl-down'));
  document.addEventListener(
    'mousemove',
    event => {
      document.body.classList.toggle('ctrl-down', event.ctrlKey || event.metaKey);
    },
    { passive: true },
  );
  document.addEventListener('pointerdown', event => {
    if (!(event.target as HTMLElement).closest('#context-menu')) $('context-menu').hidden = true;
    if (!(event.target as HTMLElement).closest('#study-more,#study-more-menu')) deps.hideStudyMenu();
    if (document.getElementById('again-menu') && !(event.target as HTMLElement).closest('#again-menu,#study-buttons'))
      deps.session.closeAgainMenu();
  });

  let treeSyncFrame = 0;
  $('workspace').addEventListener(
    'pointerdown',
    () => {
      const id = deps.workspaceEditor.current?.note.id;
      if (!id || deps.tree.selectedNode()?.id === id || treeSyncFrame) return;
      treeSyncFrame = requestAnimationFrame(() => {
        treeSyncFrame = 0;
        const target = deps.workspaceEditor.current?.note.id;
        if (target) void deps.tree.reveal(target).catch(() => {});
      });
    },
    true,
  );

  $('workspace').addEventListener(
    'wheel',
    event => {
      if (!event.ctrlKey || !event.deltaY) return;
      event.preventDefault();
      event.stopPropagation();
      const cur = deps.getFontSize();
      const next = Math.max(10, Math.min(48, cur + (event.deltaY < 0 ? 1 : -1)));
      if (next === cur) return;
      deps.applyEditorFontSize(next, event);
      deps.getConfiguration().settings.fontSize = next;
      void deps.request('settingSet', { key: 'fontSize', value: next }).catch(error => deps.message(String(error)));
    },
    { passive: false, capture: true },
  );

  $('resize').onpointerdown = event => {
    const element = event.currentTarget as HTMLElement;
    element.setPointerCapture(event.pointerId);
    const style = document.documentElement.style;
    const prior = style.getPropertyValue('--sidebar-width');
    let width: number | undefined;
    element.onpointermove = move => {
      if (move.clientX === event.clientX && width === undefined) return;
      width = Math.max(175, Math.min(520, innerWidth - move.clientX));
      style.setProperty('--sidebar-width', width + 'px');
    };
    const stop = () => {
      element.onpointermove = element.onpointerup = element.onpointercancel = element.onlostpointercapture = null;
    };
    element.onpointercancel = element.onlostpointercapture = () => {
      stop();
      style.setProperty('--sidebar-width', prior);
    };
    element.onpointerup = () => {
      stop();
      if (width !== undefined) void deps.request('settingSet', { key: 'sidebarWidth', value: width });
    };
  };

  $('minimize').onclick = () => window.reading.windowAction('minimize');
  if (window.reading.platform === 'linux') $('minimize').hidden = true;
  $('maximize').onclick = () => window.reading.windowAction('maximize');
  $('close').onclick = () => window.reading.windowAction('close');
  window.addEventListener('error', event => deps.message(event.message));
  window.addEventListener('unhandledrejection', event => deps.message(String(event.reason?.message || event.reason)));

  $('study-pause').onclick = () => deps.session.toggleRetentionHold();
  $('study-pause-review').onclick = () => deps.session.pauseReviewToTodo();
  $('study-bury').onclick = () => deps.session.bury();
  $('study-undo').onclick = deps.undoLatest;
  $('study-priority').onclick = () =>
    void deps.enqueue(async () => {
      const item = deps.session.study?.item,
        node = deps.workspaceEditor.current?.note;
      if (item?.kind !== 'reading' || node?.id !== item.id) return;
      const text = await deps.ask(
        item.ascendingTodoPriority
          ? t('待办优先度（10 最高，0 未设置）')
          : t('设置优先级（0–9，0 绝对优先、1 最高、9 最低）'),
        String(item.priority),
      );
      if (text === null) return;
      const parsed = Number(text);
      if (!text.trim() || !Number.isInteger(parsed) || parsed < 0 || parsed > (item.ascendingTodoPriority ? 10 : 9)) {
        deps.message(item.ascendingTodoPriority ? t('优先度需为 0 到 {0} 的整数。', 10) : t('优先级需为 0–9 的整数。'));
        return;
      }
      if (parsed !== item.priority) await deps.session.setPriority(node, parsed);
    });
  $('study-edit').onclick = () => void deps.enqueue(() => deps.session.toggleEditing());
  $('study-more').onclick = () => {
    const menu = $('study-more-menu');
    menu.hidden = !menu.hidden;
    $('study-more').setAttribute('aria-expanded', String(!menu.hidden));
  };
  $('study-browse').onclick = () => {
    deps.hideStudyMenu();
    void window.reading
      .openBrowserWindow(undefined, deps.workspaceEditor.current?.note.id || null, deps.zone ?? undefined)
      .catch(() => {});
  };

  for (const button of $('highlight-controls').querySelectorAll<HTMLButtonElement>('button'))
    button.onclick = () => {
      const key = button.dataset.highlight as 'all' | HighlightKey | undefined;
      if (key) deps.toggleHighlightKey(key);
    };

  if (!deps.hasZoneTree)
    bindTreeFilters(
      $('directory-filters'),
      type =>
        void deps.enqueue(async () => {
          const all: TreeType[] = ['topic', 'material', 'cloze'];
          const cur = deps.getDirectoryTypes();
          const next =
            type === 'all'
              ? cur.length === 3
                ? []
                : [...all]
              : cur.includes(type)
                ? cur.filter(value => value !== type)
                : [...cur, type];
          deps.setDirectoryTypes(next);
          deps.applyDirectoryTypes();
          await deps.tree.setTypes(next);
          await deps.request('settingSet', { key: 'directoryTypes', value: next });
        }),
    );

  bindFilterPopoverBackdrop();
  setInterval(() => {
    if (
      deps.soloWindow ||
      deps.soloCard ||
      document.hidden ||
      !document.hasFocus() ||
      document.querySelector('dialog[open]') ||
      deps.session.busy
    )
      return;
    void deps.enqueue(async () => {
      await deps.refreshCounts();
      if (deps.session.study && !deps.session.study.item) {
        const next = await deps.session.refreshSnapshot();
        if (next?.item) await deps.session.present();
        else deps.session.renderControls();
      }
    });
  }, 15000);
  window.addEventListener('focus', () => {
    if (deps.soloWindow || deps.soloCard || document.querySelector('dialog[open]') || deps.session.busy) return;
    void deps.refreshCounts().catch(() => {});
  });

  void deps.enqueue(async () => {
    if (deps.windowFlags.isSolo) {
      const [config] = await Promise.all([deps.studyRequest('configGet'), loadContextMenus().catch(() => {})]);
      deps.setConfiguration(config);
      deps.applyConfiguration();
      if (
        await mountSoloWindow(deps.windowFlags, {
          services: {
            request: (action, payload) => deps.request(action as ActionName, payload),
            enqueue: deps.enqueue,
            message: deps.message,
            closeWindow: () => window.reading.closeCardWindow(),
          },
          views: {
            browser: deps.browser,
            mountStats: async (folderId, tab) => {
              const host = $('workspace');
              host.replaceChildren();
              const statsView = new StatisticsDialog(deps.request, () => {}, host);
              if (tab === 'reading') await statsView.openReading(folderId ?? undefined);
              else await statsView.openOverview(folderId ?? undefined);
            },
            mountGraph: async (scope, centerId, folderId) => {
              const host = $('workspace');
              host.replaceChildren();
              await mountGraphWindow(host, {
                request: (action, payload) => deps.request(action as ActionName, payload),
                openCard: id => {
                  void deps.request('cardWindow', { id }).catch(() => {});
                },
                focusCard: id => {
                  void window.reading.focusTodoCard(id).catch(() => {});
                },
                initialScope: scope,
                initialCenterId: centerId,
                initialFolderId: folderId,
              });
            },
          },
        })
      ) {
        performance.mark('reading-ready');
        return;
      }
    }
    const [config, collapsed, size, width, dbLast, localLast, savedTypes] = await Promise.all([
      deps.studyRequest('configGet'),
      deps.request<boolean>('settingGet', { key: 'directoryCollapsed' }),
      deps.request<number>('settingGet', { key: 'fontSize' }),
      deps.request<number>('settingGet', { key: 'sidebarWidth' }),
      deps.hasZoneTree ? Promise.resolve(null) : deps.request<string | null>('settingGet', { key: 'lastNode' }),
      window.reading.uiStateGet(deps.zone ? 'lastNode.' + deps.zone : 'lastNode').catch(() => null),
      deps.hasZoneTree ? Promise.resolve(null) : deps.request('settingGet', { key: 'directoryTypes' }),
      deps.hasZoneTree ? Promise.resolve() : loadContextMenus().catch(() => {}),
    ]);
    deps.setConfiguration(config);
    deps.applyConfiguration();
    deps.setDirectoryCollapsed(!!collapsed);
    deps.applyDirectory();
    if (size) deps.applyEditorFontSize(Math.max(10, Math.min(48, size)));
    document.documentElement.dataset.theme = 'dark';
    if (width) document.documentElement.style.setProperty('--sidebar-width', width + 'px');
    if (deps.hasZoneTree) {
      await deps.tree.initialize();
      const zoneLast = typeof localLast === 'string' && localLast ? localLast : null;
      const lastNote = zoneLast ? await deps.request<Material | null>('get', { id: zoneLast }) : null;
      if (lastNote?.kind === (deps.zone === 'review' ? 'cloze' : 'material')) await deps.open(lastNote.id);
      else deps.emptyWorkspace(deps.zone === 'review' ? t('从复习树中选择卡片。') : t('从体系树中选择卡片。'));
      void deps.refreshCounts().catch(() => {});
      performance.mark('reading-ready');
      return;
    }

    const last = typeof localLast === 'string' && localLast ? localLast : dbLast;
    if (deps.windowFlags.mode === 'main' && typeof last === 'string' && last)
      void window.reading.uiStateSet('lastNode', last).catch(() => {});
    const allTypes: TreeType[] = ['topic', 'material', 'cloze'];
    let types: TreeType[] = Array.isArray(savedTypes)
      ? savedTypes.filter(type => ['topic', 'material', 'cloze'].includes(type))
      : allTypes;
    try {
      if (!localStorage.getItem('ir.directoryTypes.emptyIsAll')) {
        if (types.length === 0) types = [...allTypes];
        localStorage.setItem('ir.directoryTypes.emptyIsAll', '1');
      }
    } catch {}
    deps.setDirectoryTypes(types);
    deps.applyDirectoryTypes();
    await deps.tree.setTypes(types);
    void deps.refreshCounts().catch(() => {});

    if (deps.soloCard) {
      document.body.classList.add('solo-card');
      if (await deps.request('get', { id: deps.soloCard })) await deps.open(deps.soloCard);
      else deps.emptyWorkspace(t('这张卡片已被删除。'));
    } else if (last && (await deps.request('get', { id: last }))) await deps.open(last);
    else {
      const roots = await deps.request<{ items: TreeNode[] }>('children', {});
      const first = roots.items[0];
      if (first) {
        deps.setActiveFolderId(first.id);
        await deps.tree.reveal(first.id);
        deps.emptyWorkspace(t('展开文件夹选择内容，或在文件夹内右键新建。'));
      } else deps.emptyWorkspace(t('右键目录空白处新建文件夹。'));
    }
    performance.mark('reading-ready');
  });
}
