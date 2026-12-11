import { mountAddCardWindow } from '../browser';

/**
 * 独立窗口的入口参数。主窗口、独立编辑窗口（`?card=`）、独立浏览窗口（`?browser=1`）、
 * 独立「添加卡片」窗口（`?add=1`）共用同一份渲染产物，靠查询参数决定装配方式。
 */
export type WindowFlags = {
  mode: 'main' | 'review' | 'system' | 'card' | 'browser' | 'add' | 'stats' | 'graph';

  isSolo: boolean;
  cardId: string | null;
  addFolderId: string | null;
  addReviewDeckId: string | null;
  statsFolderId: string | null;
  statsTab: 'review' | 'reading';
  graphScope: 'global' | 'local';
  graphCenterId: string | null;
  graphFolderId: string | null;
  browseStatus?: 'conflict';
  browseCard: string | null;
  browseZone: 'main' | 'review' | 'system';
};

export function readWindowFlags(search: string): WindowFlags {
  const params = new URLSearchParams(search);
  const card = params.get('card');
  const add = params.get('add') === '1';
  const stats = params.get('stats') === '1';
  const graph = params.get('graph') === '1';
  const browser = params.get('browser') === '1';
  const review = params.get('review') === '1';
  const system = params.get('system') === '1';
  const rawZone = params.get('zone');
  const mode: WindowFlags['mode'] = add
    ? 'add'
    : stats
      ? 'stats'
      : graph
        ? 'graph'
        : browser
          ? 'browser'
          : card
            ? 'card'
            : review
              ? 'review'
              : system
                ? 'system'
                : 'main';
  return {
    mode,
    isSolo: add || browser || stats || graph,
    cardId: mode === 'card' ? card : null,
    addFolderId: add ? params.get('folderId') : null,
    addReviewDeckId: add ? params.get('reviewDeckId') : null,
    statsFolderId: stats ? params.get('folderId') : null,
    statsTab: params.get('tab') === 'reading' ? 'reading' : 'review',
    graphScope: params.get('scope') === 'local' ? 'local' : 'global',
    graphCenterId: graph ? params.get('centerId') : null,
    graphFolderId: graph ? params.get('folderId') : null,
    browseStatus: params.get('status') === 'conflict' ? 'conflict' : undefined,
    browseCard: params.get('select'),
    browseZone: rawZone === 'review' || rawZone === 'system' ? rawZone : 'main',
  };
}

export type SoloWindowDeps = {
  services: {
    request: <T = unknown>(action: string, payload?: unknown) => Promise<T>;
    enqueue: (action: () => Promise<void>) => Promise<void>;
    message: (text: string) => void;
    closeWindow: () => void;
  };
  views: {
    browser: { open(status?: 'conflict', card?: string | null, zone?: 'main' | 'review' | 'system'): void };
    mountStats: (folderId: string | null, tab: 'review' | 'reading') => Promise<void>;
    mountGraph: (scope: 'global' | 'local', centerId: string | null, folderId: string | null) => Promise<void>;
  };
};

export async function mountSoloWindow(flags: WindowFlags, deps: SoloWindowDeps): Promise<boolean> {
  if (!flags.isSolo) return false;
  if (flags.mode === 'add') {
    await mountAddCardWindow({
      reviewDeckId: flags.addReviewDeckId,
      request: deps.services.request,
      enqueue: deps.services.enqueue,
      message: deps.services.message,
      close: deps.services.closeWindow,
    });
    return true;
  }
  if (flags.mode === 'stats') {
    document.body.classList.add('solo-stats');
    await deps.views.mountStats(flags.statsFolderId, flags.statsTab);
    return true;
  }
  if (flags.mode === 'graph') {
    document.body.classList.add('solo-graph');
    await deps.views.mountGraph(flags.graphScope, flags.graphCenterId, flags.graphFolderId);
    return true;
  }
  document.body.classList.add('solo-browser');
  deps.views.browser.open(flags.browseStatus, flags.browseCard, flags.browseZone);
  return true;
}
