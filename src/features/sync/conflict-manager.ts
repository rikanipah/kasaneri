import { getLocale, t } from '../../core/i18n';
import { errorText } from '../../core/errors';
import { preferenceHint } from '../../ui/preference-kit';
import type { SyncConflictHistory, SyncConflictItem } from '../../core/model';

export type ConflictManagerDeps = {
  section: (name: string) => HTMLElement;
  openConflicts: (nodeId?: string) => void;
};

export type ConflictManager = {
  section: HTMLElement;
  refresh: () => Promise<void>;
};

type ContentItem = Extract<SyncConflictItem, { kind: 'content' }>;
type ScheduleItem = Extract<SyncConflictItem, { kind: 'schedule' }>;
type WaitingItem = { nodeId: string; reason: string; title: string; ids: string[] };

const time = (at: number) => (at > 0 ? new Date(at).toLocaleString(getLocale()) : '');

function reasonText(reason: string): string {
  switch (reason) {
    case 'attachment': return t('缺附件，等对端把附件传完会自动写回');
    case 'parent': return t('上级卡片还没同步过来');
    case 'source': return t('来源卡片还没同步过来');
    case 'children': return t('这张卡还有子卡片没处理');
    case 'editing': return t('正在编辑，先保存并关闭编辑窗口');
    case 'structure': return t('两端结构不一致（类型或位置对不上）');
    case 'history': return t('版本还没收齐，再同步一次');
    case 'deletion': return t('删除还没写回');
    case 'restore': return t('恢复还没完成');
    case 'invalid-text': return t('标题为空，拒绝写回');
    case 'cycle': return t('会形成层级环，已跳过');
    default: return t('原因未知');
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
  const waitingHost = document.createElement('div');
  const historyHost = document.createElement('div');
  host.append(contentHost, scheduleHost, waitingHost, historyHost);

  const renderWaiting = (items: WaitingItem[]) => {
    waitingHost.replaceChildren();
    if (!items.length) return;
    const title = document.createElement('div');
    title.className = 'sync-topbar';
    const heading = document.createElement('strong');
    heading.textContent = t('待写回 · {0} 张', items.length);
    title.append(heading);
    waitingHost.append(title);
    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'setting-row';
      const label = document.createElement('span');
      label.textContent = t('{0} · {1}', item.title || item.nodeId, reasonText(item.reason));
      row.append(label);
      waitingHost.append(row);
    }
  };

  const run = async (label: string, work: () => Promise<number>) => {
    status.classList.remove('error');
    status.textContent = t('批量处理中…');
    try {
      const done = await work();
      status.textContent = t('已处理 {0} 项。', done);
      await refresh();
    } catch (reason) {
      status.classList.add('error');
      status.textContent = t('{0}失败：{1}', label, errorText(reason));
    }
  };

  const batchContent = (items: ContentItem[]) => run(t('全部采用较新版本'), async () => {
    let done = 0;
    for (const item of items) {
      const newest = newestVersion(item);
      const result = await window.reading.syncChooseContent(item.nodeId, item.versions.map(version => version.id), newest.id);
      if (result.status === 'applied' || result.status === 'current' || result.status === 'empty' || result.status === 'pending') done++;
    }
    return done;
  });

  const batchSchedule = (items: ScheduleItem[], choice: 'local' | 'incoming') => run(
    choice === 'local' ? t('全部采用本机排程') : t('全部采用对端排程'),
    async () => {
      let done = 0;
      for (const item of items) {
        if (!item.selectable) continue;
        await window.reading.syncResolveConflict(item.file, choice);
        done++;
      }
      return done;
    },
  );

  const renderContent = (items: ContentItem[]) => {
    contentHost.replaceChildren();
    const title = document.createElement('div');
    title.className = 'sync-topbar';
    const heading = document.createElement('strong');
    heading.textContent = t('卡片内容冲突 · {0} 张', items.length);
    const batch = document.createElement('button');
    batch.type = 'button';
    batch.textContent = t('全部采用较新版本');
    batch.disabled = !items.length;
    batch.onclick = () => void batchContent(items);
    title.append(heading, batch);
    contentHost.append(title);
    if (!items.length) {
      contentHost.append(preferenceHint(t('没有待处理的卡片内容冲突。')));
      return;
    }
    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'setting-row';
      const label = document.createElement('span');
      const newest = newestVersion(item);
      label.textContent = (newest.value?.title || item.nodeId) + (newest.createdAt ? ' · ' + time(newest.createdAt) : '');
      const open = document.createElement('button');
      open.type = 'button';
      open.textContent = t('处理');
      open.onclick = () => deps.openConflicts(item.nodeId);
      row.append(label, open);
      contentHost.append(row);
    }
  };

  const renderSchedule = (items: ScheduleItem[]) => {
    scheduleHost.replaceChildren();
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
    scheduleHost.append(title);
    if (!items.length) {
      scheduleHost.append(preferenceHint(t('没有待处理的排程冲突。')));
      return;
    }
    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'setting-row';
      const label = document.createElement('span');
      label.textContent = [item.nodeId, item.peer, time(item.at), item.selectable ? '' : t('记录缺少可应用的双方操作')]
        .filter(Boolean).join(' · ');
      const open = document.createElement('button');
      open.type = 'button';
      open.textContent = t('处理');
      open.onclick = () => deps.openConflicts(item.nodeId);
      row.append(label, open);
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
      label.textContent = [item.title || item.nodeId, time(item.at),
        item.choice === 'discard' ? t('已删除卡片') : t('已选版本 {0}', item.versionId.slice(0, 8))].filter(Boolean).join(' · ');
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
      label.textContent = [item.nodeId, item.peer, time(item.at), item.file].filter(Boolean).join(' · ');
      row.append(label);
      details.append(row);
    }
    historyHost.append(details);
  };

  async function refresh(): Promise<void> {
    try {
      const [conflicts, history, syncState] = await Promise.all([
        window.reading.syncConflicts(),
        window.reading.syncConflictHistory(),
        window.reading.syncStatus(true).catch(() => null),
      ]);
      const content = conflicts.items.filter((item): item is ContentItem => item.kind === 'content');
      const schedule = conflicts.items.filter((item): item is ScheduleItem => item.kind === 'schedule');
      renderContent(content);
      renderSchedule(schedule);
      renderWaiting((syncState?.pendingItems ?? []) as WaitingItem[]);
      renderHistory(history);
    } catch (reason) {
      status.classList.add('error');
      status.textContent = errorText(reason);
    }
  }

  void refresh();
  return { section: card, refresh };
}
