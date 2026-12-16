/** 协调同步冲突弹窗、裁决和历史读取。 */
import { clearRatingPanel } from './clear-ratings';
import { readingPointIssues } from './point-issues';
import { getLocale, t } from '../../core/i18n';
import { errorText } from '../../core/errors';
import { preferenceHint } from '../../ui/preference-hint';
import type { SyncConflictHistory, SyncConflictItem, SyncPendingItem, SyncStructureConflict } from '../../core/model';

export type ConflictManagerDeps = {
  section: (name: string) => HTMLElement;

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

function reasonText(reason: string): string {
  switch (reason) {
    case 'attachment':
      return t('缺附件，等对端把附件传完会自动写回');
    case 'parent':
      return t('上级卡片还没同步过来');
    case 'source':
      return t('来源卡片还没同步过来');
    case 'children':
      return t('父卡有尚未处理的子卡，删除暂缓。');
    case 'editing':
      return t('正在编辑，先保存并关闭编辑窗口');
    case 'structure':
      return t('两端结构不一致（类型或位置对不上）');
    case 'history':
      return t('版本还没收齐，再同步一次');
    case 'deletion':
      return t('删除还没写回');
    case 'restore':
      return t('请选择保留删除或重建卡片');
    case 'invalid-text':
      return t('标题为空，拒绝写回');
    case 'cycle':
      return t('会形成层级环，已跳过');
    default:
      return t('原因未知');
  }
}

function newestVersion(item: ContentItem) {
  return [...item.versions].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0) || b.id.localeCompare(a.id))[0];
}

export function createConflictManager(deps: ConflictManagerDeps): ConflictManager {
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
  const historyHost = document.createElement('div');
  const clearHost = document.createElement('div');
  const refreshClearRatings = clearRatingPanel(clearHost, status);
  host.append(readingPointIssues(), clearHost, contentHost, scheduleHost, structureHost, waitingHost, historyHost);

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
        else await window.reading.syncNow();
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
        else await window.reading.syncFullContent();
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
  const renderStructure = (items: SyncStructureConflict[]) => {
    structureHost.replaceChildren();
    const title = document.createElement('div');
    title.className = 'sync-topbar';
    const heading = document.createElement('strong');
    heading.textContent = t('结构冲突 · {0} 条', items.length);
    const openFirst = document.createElement('button');
    openFirst.type = 'button';
    openFirst.textContent = t('处理');
    openFirst.disabled = !items.length;
    openFirst.onclick = () => {
      if (items[0]) deps.openConflicts(items[0].nodeId);
    };
    title.append(heading, openFirst);
    structureHost.append(title);
    if (!items.length) {
      structureHost.append(preferenceHint(t('没有待处理的结构冲突。')));
      return;
    }
    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'setting-row is-clickable';
      const label = document.createElement('span');
      label.textContent = t('{0} · {1}', item.title || item.nodeId, reasonText(item.reason));
      row.onclick = () => deps.openConflicts(item.nodeId);
      row.append(label);
      structureHost.append(row);
      if (item.reason === 'children' && item.ids.length) {
        const names = item.blockingCards?.map(card => card.title || card.id) ?? item.ids.slice(0, 5);
        structureHost.append(preferenceHint(t('阻止删除的子卡（{0} 张）：{1}', item.ids.length, names.join('、'))));
      }
    }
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
        await window.reading.syncResolveConflict(item.file, choice);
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
    const title = document.createElement('div');
    title.className = 'sync-topbar';
    const heading = document.createElement('strong');
    heading.textContent = t('卡片内容冲突 · {0} 张', items.length);
    const openFirst = document.createElement('button');
    openFirst.type = 'button';
    openFirst.textContent = t('处理');
    openFirst.disabled = !items.length;
    openFirst.onclick = () => {
      if (items[0]) deps.openConflicts(items[0].nodeId);
    };
    title.append(heading, openFirst);
    contentHost.append(title);
    if (!items.length) {
      contentHost.append(preferenceHint(t('没有待处理的卡片内容冲突。')));
      return;
    }
    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'setting-row is-clickable';
      const label = document.createElement('span');
      const newest = newestVersion(item);
      label.textContent =
        (newest.value?.title || item.nodeId) + (newest.createdAt ? ' · ' + time(newest.createdAt) : '');
      row.onclick = () => deps.openConflicts(item.nodeId);
      row.append(label);
      contentHost.append(row);
    }
  };

  const renderSchedule = (items: ScheduleItem[]) => {
    scheduleHost.replaceChildren();
    const title = document.createElement('div');
    title.className = 'sync-topbar';
    const heading = document.createElement('strong');
    heading.textContent = t('排程冲突 · {0} 条', items.length);
    const openFirst = document.createElement('button');
    openFirst.type = 'button';
    openFirst.textContent = t('处理');
    openFirst.disabled = !items.length;
    openFirst.onclick = () => {
      if (items[0]) deps.openConflicts(items[0].nodeId);
    };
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
    title.append(heading, openFirst, applyLocal, applyRemote);
    scheduleHost.append(title);
    if (!items.length) {
      scheduleHost.append(preferenceHint(t('没有待处理的排程冲突。')));
      return;
    }
    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'setting-row is-clickable';
      const label = document.createElement('span');
      label.textContent = [
        item.nodeId,
        item.peer,
        time(item.at),
        item.sourceMismatch
          ? t('排程文件与数据库记录不一致，已停用此处的选择和删除。')
          : item.selectable
            ? ''
            : t('记录缺少可应用的双方操作'),
      ]
        .filter(Boolean)
        .join(' · ');
      row.onclick = () => deps.openConflicts(item.nodeId);
      row.append(label);
      scheduleHost.append(row);
    }
  };

  const renderHistory = (history: SyncConflictHistory) => {
    historyHost.replaceChildren();
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = t('历史记录 · 内容 {0} / 排程 {1}', history.content.length, history.schedule.length);
    details.append(summary);
    const contentTitle = document.createElement('div');
    contentTitle.className = 'preference-hint';
    contentTitle.textContent = t('卡片内容冲突');
    details.append(contentTitle);
    if (!history.content.length) details.append(preferenceHint(t('还没有处理过的内容冲突。')));
    for (const item of history.content) {
      const row = document.createElement('div');
      row.className = 'setting-row';
      const label = document.createElement('span');
      label.textContent = [
        item.title || item.nodeId,
        time(item.at),
        item.choice === 'discard' ? t('已删除卡片') : t('已选版本 {0}', item.versionId.slice(0, 8)),
      ]
        .filter(Boolean)
        .join(' · ');
      row.append(label);
      details.append(row);
    }
    const scheduleTitle = document.createElement('div');
    scheduleTitle.className = 'preference-hint';
    scheduleTitle.textContent = t('排程冲突');
    details.append(scheduleTitle);
    if (!history.schedule.length) details.append(preferenceHint(t('还没有归档的排程冲突。')));
    for (const item of history.schedule) {
      const row = document.createElement('div');
      row.className = 'setting-row';
      const label = document.createElement('span');
      label.textContent = [
        item.nodeId,
        item.peer,
        time(item.at),
        item.reason === '已被最新选择取代' ? t('已被最新选择取代') : '',
        item.file,
      ]
        .filter(Boolean)
        .join(' · ');
      row.append(label);
      details.append(row);
    }
    historyHost.append(details);
  };

  let refreshVersion = 0;
  async function reload(): Promise<string | undefined> {
    const version = ++refreshVersion;
    void refreshClearRatings();
    try {
      const [conflicts, history] = await Promise.all([
        window.reading.syncConflicts(),
        window.reading.syncConflictHistory(),
      ]);
      if (version !== refreshVersion) return;
      const content = conflicts.items.filter((item): item is ContentItem => item.kind === 'content');
      const schedule = conflicts.items.filter((item): item is ScheduleItem => item.kind === 'schedule');
      renderContent(content);
      renderSchedule(schedule);
      const structure = conflicts.items.filter((item): item is SyncStructureConflict => item.kind === 'structure');
      renderStructure(structure);
      renderHistory(history);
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
