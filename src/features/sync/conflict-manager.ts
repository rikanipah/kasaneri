/** 协调同步冲突弹窗、裁决和历史读取。 */
import { createConflictList } from './conflicts';
import { SyncPanelState } from './panel-state';
import type { LibraryConflicts } from '../../core/model';
import { clearRatingPanel } from './clear-ratings';
import { readingPointIssues } from './point-issues';
import { getLocale, t } from '../../core/i18n';
import { errorText } from '../../core/errors';
import { preferenceHint } from '../../ui/preference-hint';
import type { SyncConflictHistory, SyncConflictItem, SyncPendingItem, SyncStructureConflict } from '../../core/model';

export type ConflictManagerHosts = {
  content: HTMLElement;
  schedule: HTMLElement;
  points: HTMLElement;
  settings: HTMLElement;
  onCounts?: (counts: { content: number; schedule: number; settings: number }) => void;
};

export type ConflictManagerDeps = {
  controls?: LibraryConflicts;
  section: (name: string) => HTMLElement;
  hosts?: ConflictManagerHosts;

  openConflicts: (nodeId?: string) => void;

  retryPending?: () => Promise<void>;

  fullSync?: () => Promise<void>;
};

export type ConflictManager = {
  refreshClearRatings: () => Promise<void>;
  section: HTMLElement;
  refresh: () => Promise<void>;
  renderPending: (items: readonly SyncPendingItem[]) => void;
};

type ContentItem = Extract<SyncConflictItem, { kind: 'content' }>;
type ScheduleItem = Extract<SyncConflictItem, { kind: 'schedule' }>;

const time = (at: number) => (at > 0 ? new Date(at).toLocaleString(getLocale()) : '');

const REASONS: Record<string, string> = {
  attachment: '缺附件，等对端把附件传完会自动写回',
  parent: '上级卡片还没同步过来',
  source: '来源卡片还没同步过来',
  children: '父卡有尚未处理的子卡，删除暂缓。',
  editing: '正在编辑，先保存并关闭编辑窗口',
  structure: '两端结构不一致（类型或位置对不上）',
  history: '版本还没收齐，再同步一次',
  deletion: '删除还没写回',
  restore: '请选择保留删除或重建卡片',
  'invalid-text': '标题为空，拒绝写回',
  cycle: '会形成层级环，已跳过',
};
const reasonText = (reason: string) => t(REASONS[reason] || '原因未知');

function newestVersion(item: ContentItem) {
  return [...item.versions].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0) || b.id.localeCompare(a.id))[0];
}

export function createConflictManager(deps: ConflictManagerDeps): ConflictManager {
  const api = deps.controls ?? window.syncControls ?? window.reading;
  const card = deps.section(t('冲突文件'));
  const host = document.createElement('div');
  host.className = 'sync-conflict-manager';
  const status = document.createElement('p');
  status.className = 'preference-hint';
  status.setAttribute('role', 'status');
  card.append(host, status);

  const contentHost = document.createElement('div');
  const scheduleHost = document.createElement('div');
  const structureHost = document.createElement('div');
  const waitingHost = document.createElement('div');
  const contentHistoryHost = document.createElement('div');
  const scheduleHistoryHost = document.createElement('div');
  const clearHost = document.createElement('div');
  const pointsSection = readingPointIssues(api);
  const refreshClearRatings = clearRatingPanel(clearHost, status, api);
  const counts = { content: 0, schedule: 0, settings: 0 };
  const publishCounts = () => deps.hosts?.onCounts?.({ ...counts });

  if (deps.hosts) {
    deps.hosts.content.append(contentHost, structureHost, waitingHost, contentHistoryHost);
    deps.hosts.schedule.append(clearHost, scheduleHost, scheduleHistoryHost);
    deps.hosts.points.append(pointsSection);
  } else {
    host.append(pointsSection, clearHost, contentHost, scheduleHost, structureHost, waitingHost, contentHistoryHost);
  }

  if (deps.controls) {
    const settingsContainer = deps.hosts ? deps.hosts.settings : host;
    const settingsEmpty = preferenceHint(t('没有待处理的设置冲突。'));
    const settingsCard = document.createElement('div');
    settingsCard.className = 'conflict-group';
    const settingsBar = document.createElement('div');
    settingsBar.className = 'sync-topbar';
    const settingsTitle = document.createElement('strong');
    settingsTitle.textContent = t('设置冲突');
    settingsBar.append(settingsTitle);
    const settingsList = document.createElement('div');
    settingsList.className = 'conflict-list';
    settingsCard.append(settingsBar, settingsList, settingsEmpty);
    settingsContainer.append(settingsCard);
    const settings = createConflictList({
      state: new SyncPanelState(),
      section() {
        return settingsList;
      },
      async resolve(key, choice) {
        try {
          await api.syncResolveSettingsConflict(key, choice);
        } finally {
          const next = await api.syncSettingsConflicts();
          counts.settings = next.length;
          settingsTitle.textContent = t('设置冲突 · {0} 项', next.length);
          settingsEmpty.hidden = next.length > 0;
          settings.render(next);
          publishCounts();
        }
      },
    });
    void api
      .syncSettingsConflicts()
      .then(items => {
        counts.settings = items.length;
        settingsTitle.textContent = t('设置冲突 · {0} 项', items.length);
        settingsEmpty.hidden = items.length > 0;
        settings.render(items);
        publishCounts();
      })
      .catch(error => {
        status.textContent = errorText(error);
      });
  }

  const renderWaiting = (container: HTMLElement, groupTitle: string, items: readonly SyncPendingItem[]) => {
    container.replaceChildren();
    if (!items.length) return;
    const title = document.createElement('div');
    title.className = 'sync-topbar';
    const heading = document.createElement('strong');
    heading.textContent = groupTitle;
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.textContent = t('立即重试');
    retry.onclick = async () => {
      retry.disabled = true;
      status.classList.remove('error');
      status.textContent = t('正在重新同步并尝试写回…');
      try {
        if (deps.retryPending) await deps.retryPending();
        else await (window.syncControls ?? window.reading).syncNow();
        await refresh();
        status.textContent = t('已完成一轮重试。');
      } catch (reason) {
        status.classList.add('error');
        status.textContent = t('{0}失败：{1}', t('立即重试'), errorText(reason));
      } finally {
        retry.disabled = false;
      }
    };
    const resync = document.createElement('button');
    resync.type = 'button';
    resync.textContent = t('全量补同步');
    resync.onclick = async () => {
      resync.disabled = true;
      status.classList.remove('error');
      status.textContent = t('正在扫描并同步全部卡片内容…');
      try {
        if (deps.fullSync) await deps.fullSync();
        else await (window.syncControls ?? window.reading).syncFullContent();
        await refresh();
        status.textContent = t('已完成全量补同步。');
      } catch (reason) {
        status.classList.add('error');
        status.textContent = t('{0}失败：{1}', t('全量补同步'), errorText(reason));
      } finally {
        resync.disabled = false;
      }
    };
    title.append(heading, retry, resync);
    container.append(title);
    container.append(
      preferenceHint(
        t(
          '卡片内容已收到，但因依赖卡片/附件未就绪或正在编辑暂未写入本地；可点「立即重试」，若长时间不消失可点「全量补同步」。',
        ),
      ),
    );
    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'setting-row';
      const label = document.createElement('span');
      label.textContent = t('{0} · {1}', item.title || item.nodeId, reasonText(item.reason));
      row.append(label);
      container.append(row);
      if (item.reason === 'children' && item.ids.length) {
        const names = item.blockingCards?.map(card => card.title || card.id) ?? item.ids.slice(0, 5);
        container.append(preferenceHint(t('阻止删除的子卡（{0} 张）：{1}', item.ids.length, names.join('、'))));
      }
    }
  };
  const makeRow = (titleText: string, sublines: Array<{ text: string; warn?: boolean }>, onOpen?: () => void) => {
    const row = document.createElement('div');
    row.className = onOpen ? 'setting-row is-clickable' : 'setting-row';
    const meta = document.createElement('div');
    meta.className = 'conflict-meta';
    const heading = document.createElement('b');
    heading.textContent = titleText;
    meta.append(heading);
    for (const sub of sublines) {
      if (!sub.text) continue;
      const small = document.createElement('small');
      if (sub.warn) small.className = 'warn';
      small.textContent = sub.text;
      meta.append(small);
    }
    row.append(meta);
    if (onOpen) {
      row.onclick = onOpen;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = t('处理');
      btn.onclick = event => {
        event.stopPropagation();
        onOpen();
      };
      row.append(btn);
    }
    return row;
  };

  const renderStructure = (items: SyncStructureConflict[]) => {
    structureHost.replaceChildren();
    const box = document.createElement('div');
    box.className = 'conflict-group';
    const title = document.createElement('div');
    title.className = 'sync-topbar';
    const heading = document.createElement('strong');
    heading.textContent = t('结构冲突 · {0} 条', items.length);
    title.append(heading);
    box.append(title);
    if (!items.length) {
      box.append(preferenceHint(t('没有待处理的结构冲突。')));
      structureHost.append(box);
      return;
    }
    const list = document.createElement('div');
    list.className = 'conflict-list';
    for (const item of items) {
      const subs: Array<{ text: string; warn?: boolean }> = [{ text: reasonText(item.reason) }];
      if (item.reason === 'children' && item.ids.length) {
        const names = item.blockingCards?.map(card => card.title || card.id) ?? item.ids.slice(0, 5);
        subs.push({ text: t('阻止删除的子卡（{0} 张）：{1}', item.ids.length, names.join('、')), warn: true });
      }
      list.append(makeRow(item.title || item.nodeId, subs, () => deps.openConflicts(item.nodeId)));
    }
    box.append(list);
    structureHost.append(box);
  };
  const isStructure = (item: SyncPendingItem) =>
    item.reason === 'children' || item.reason === 'structure' || item.reason === 'cycle' || item.reason === 'restore';
  let pendingSignature = '[]';
  let observedStructure = '[]';
  const renderPending = (items: readonly SyncPendingItem[]) => {
    const signature = JSON.stringify(items);
    if (pendingSignature === signature) return;
    pendingSignature = signature;
    const structural = JSON.stringify(items.filter(isStructure));
    if (structural !== observedStructure) {
      observedStructure = structural;
      void refresh();
    }
    const waiting = items.filter(item => !isStructure(item));
    renderWaiting(waitingHost, t('待写回 · {0} 张', waiting.length), waiting);
  };

  let resolving = false;
  const batchSchedule = async (items: ScheduleItem[], choice: 'local' | 'incoming') => {
    if (resolving) return;
    resolving = true;
    status.classList.remove('error');
    status.textContent = t('批量处理中…');
    const completed = new Set<string>();
    let failure = '';
    try {
      for (const item of items) {
        if (!item.selectable) continue;
        await api.syncResolveConflict(item.file, choice);
        completed.add(item.file);
      }
    } catch (reason) {
      const label = choice === 'local' ? t('全部采用本机排程') : t('全部采用对端排程');
      failure = t('{0}失败：{1}', label, errorText(reason));
    }
    try {
      // 每项独立提交。即使重新读取失败，重试也应跳过已归档的文件。
      if (completed.size) renderSchedule(items.filter(item => !completed.has(item.file)));
      const refreshError = await reload();
      const message = failure || refreshError;
      if (message) status.classList.add('error');
      status.textContent = [t('已处理 {0} 项。', completed.size), message].filter(Boolean).join(' ');
    } finally {
      resolving = false;
    }
  };

  const renderContent = (items: ContentItem[]) => {
    contentHost.replaceChildren();
    const box = document.createElement('div');
    box.className = 'conflict-group';
    const title = document.createElement('div');
    title.className = 'sync-topbar';
    const heading = document.createElement('strong');
    heading.textContent = t('卡片内容冲突 · {0} 张', items.length);
    title.append(heading);
    box.append(title);
    if (!items.length) {
      box.append(preferenceHint(t('没有待处理的卡片内容冲突。')));
      contentHost.append(box);
      return;
    }
    const list = document.createElement('div');
    list.className = 'conflict-list';
    for (const item of items) {
      const newest = newestVersion(item);
      list.append(
        makeRow(newest.value?.title || item.nodeId, [{ text: newest.createdAt ? time(newest.createdAt) : '' }], () =>
          deps.openConflicts(item.nodeId),
        ),
      );
    }
    box.append(list);
    contentHost.append(box);
  };

  const scheduleKind = (item: ScheduleItem): 'review' | 'todo' => {
    const detail = item.detail as { incoming?: { kind?: string }; local?: { kind?: string } } | undefined;
    const kind = detail?.incoming?.kind ?? detail?.local?.kind;
    return kind === 'reading' ? 'todo' : 'review';
  };

  const renderSchedule = (items: ScheduleItem[]) => {
    scheduleHost.replaceChildren();
    const box = document.createElement('div');
    box.className = 'conflict-group';
    const title = document.createElement('div');
    title.className = 'sync-topbar';
    const heading = document.createElement('strong');
    heading.textContent = t('排程冲突 · {0} 条', items.length);
    const applyLocal = document.createElement('button');
    applyLocal.type = 'button';
    applyLocal.textContent = t('全部采用本机排程');
    applyLocal.disabled = !items.some(item => item.selectable);
    applyLocal.onclick = () => void batchSchedule(items, 'local');
    const applyRemote = document.createElement('button');
    applyRemote.type = 'button';
    applyRemote.textContent = t('全部采用对端排程');
    applyRemote.disabled = !items.some(item => item.selectable);
    applyRemote.onclick = () => void batchSchedule(items, 'incoming');
    title.append(heading, applyLocal, applyRemote);
    box.append(title);
    if (!items.length) {
      box.append(preferenceHint(t('没有待处理的排程冲突。')));
      scheduleHost.append(box);
      return;
    }
    const reviewItems = items.filter(item => scheduleKind(item) === 'review');
    const todoItems = items.filter(item => scheduleKind(item) === 'todo');
    const groups: Array<[string, ScheduleItem[]]> = [
      [t('复习排程冲突'), reviewItems],
      [t('待办排程冲突'), todoItems],
    ];
    for (const [subTitle, subItems] of groups) {
      if (!subItems.length) continue;
      const subHead = document.createElement('div');
      subHead.className = 'conflict-subhead';
      subHead.textContent = `${subTitle} (${subItems.length})`;
      box.append(subHead);
      const list = document.createElement('div');
      list.className = 'conflict-list';
      for (const item of subItems) {
        const note = item.sourceMismatch
          ? t('排程文件与数据库记录不一致，已停用此处的选择和删除。')
          : item.selectable
            ? ''
            : t('记录缺少可应用的双方操作');
        list.append(
          makeRow(
            item.nodeId,
            [
              { text: [subTitle, item.peer, time(item.at)].filter(Boolean).join(' · ') },
              ...(note ? [{ text: note, warn: true }] : []),
            ],
            () => deps.openConflicts(item.nodeId),
          ),
        );
      }
      box.append(list);
    }
    scheduleHost.append(box);
  };

  const renderHistory = (history: SyncConflictHistory) => {
    contentHistoryHost.replaceChildren();
    scheduleHistoryHost.replaceChildren();
    const contentRow = (item: SyncConflictHistory['content'][number]) =>
      makeRow(item.title || item.nodeId, [
        {
          text: [
            time(item.at),
            item.choice === 'discard' ? t('已删除卡片') : t('已选版本 {0}', item.versionId.slice(0, 8)),
          ]
            .filter(Boolean)
            .join(' · '),
        },
      ]);
    const scheduleRow = (item: SyncConflictHistory['schedule'][number]) =>
      makeRow(item.nodeId, [
        {
          text: [item.peer, time(item.at), item.reason === '已被最新选择取代' ? t('已被最新选择取代') : '', item.file]
            .filter(Boolean)
            .join(' · '),
        },
      ]);
    const makeDetails = (titleText: string, rows: HTMLElement[], emptyText?: string) => {
      const details = document.createElement('details');
      const summary = document.createElement('summary');
      summary.textContent = titleText;
      details.append(summary);
      if (!rows.length && emptyText) details.append(preferenceHint(emptyText));
      for (const row of rows) details.append(row);
      return details;
    };
    if (!deps.hosts) {
      contentHistoryHost.append(
        makeDetails(t('历史记录 · 内容 {0} / 排程 {1}', history.content.length, history.schedule.length), [
          ...history.content.map(contentRow),
          ...history.schedule.map(scheduleRow),
        ]),
      );
      return;
    }
    contentHistoryHost.append(
      makeDetails(
        t('历史记录 · {0}', history.content.length),
        history.content.map(contentRow),
        t('还没有处理过的内容冲突。'),
      ),
    );
    scheduleHistoryHost.append(
      makeDetails(
        t('历史记录 · {0}', history.schedule.length),
        history.schedule.map(scheduleRow),
        t('还没有归档的排程冲突。'),
      ),
    );
  };

  let refreshVersion = 0;
  async function reload(): Promise<string | undefined> {
    const version = ++refreshVersion;
    void refreshClearRatings();
    try {
      const [conflicts, history] = await Promise.all([api.syncConflicts(), api.syncConflictHistory()]);
      if (version !== refreshVersion) return;
      const content = conflicts.items.filter((item): item is ContentItem => item.kind === 'content');
      const schedule = conflicts.items.filter((item): item is ScheduleItem => item.kind === 'schedule');
      const structure = conflicts.items.filter((item): item is SyncStructureConflict => item.kind === 'structure');
      counts.content = content.length + structure.length;
      counts.schedule = schedule.length;
      renderContent(content);
      renderSchedule(schedule);
      renderStructure(structure);
      renderHistory(history);
      publishCounts();
    } catch (reason) {
      if (version === refreshVersion) return errorText(reason);
    }
  }

  async function refresh(): Promise<void> {
    const message = await reload();
    if (message) {
      status.classList.add('error');
      status.textContent = message;
    }
  }

  void refresh();
  return { section: card, refresh, renderPending, refreshClearRatings };
}
