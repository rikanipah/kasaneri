/** 浏览窗口的同步冲突加载、分组与冲突处理弹窗调度。 */
import { t } from '../../core/i18n';
import type { Material, SyncConflictItem } from '../../core/model';
import { showSyncConflicts, type ConflictGroup } from '../preferences';
import type { StatisticsDialog } from '../statistics';

export interface BrowserConflictsHost {
  conflicts: Map<string, SyncConflictItem[]>;
  readonly nodes: Map<string, { title?: string; deletedAt?: string | null }>;
  beforeQuery(): Promise<void>;
  contentChanged(id: string): Promise<void>;
  reloadEdit(id: string): Promise<void>;
  refresh(): void;
}

export async function showBrowserInformation(host: {
  conflicts: Map<string, SyncConflictItem[]>;
  readonly nodes: Map<string, { title?: string; deletedAt?: string | null }>;
  readonly activeId: string | null;
  infoId: string | null;
  readonly information: StatisticsDialog;
  element(id: string): HTMLElement;
  onOpenConflict(id: string): Promise<void>;
}): Promise<void> {
  const id = host.activeId,
    pane = host.element('browser-information');
  const scroll = host.infoId === id ? pane.scrollTop : 0;
  host.infoId = id;
  host.information.clear();
  if (id && host.nodes.has(id) && !host.nodes.get(id)?.deletedAt) {
    await host.information.openCard(id);
    if (host.activeId === id) {
      const conflictSection = renderBrowserConflictSection(
        {
          conflicts: host.conflicts,
          nodes: host.nodes,
          beforeQuery: async () => {},
          contentChanged: async () => {},
          reloadEdit: async () => {},
          refresh: () => {},
        },
        id,
        host.onOpenConflict,
      );
      if (conflictSection) {
        const body = pane.querySelector('.browser-card-info');
        const heading = body?.querySelector('.statistics-heading');
        if (heading) heading.after(conflictSection);
        else body?.prepend(conflictSection);
      }
    }
  }
  if (host.activeId === id) pane.scrollTop = scroll;
}

export function renderBrowserConflictSection(
  host: BrowserConflictsHost,
  id: string,
  onOpen: (id: string) => Promise<void>,
): HTMLElement | null {
  const items = host.conflicts.get(id);
  if (!items?.length) return null;
  const section = document.createElement('section');
  section.className = 'browser-conflict-section';
  const head = document.createElement('div');
  head.className = 'browser-conflict-section-head';
  const title = document.createElement('h4');
  title.textContent = t('同步冲突');
  const handle = document.createElement('button');
  handle.type = 'button';
  handle.textContent = t('处理');
  handle.onclick = () => void onOpen(id);
  head.append(title, handle);
  section.append(head);
  const list = document.createElement('div');
  list.className = 'browser-conflict-section-list';
  for (const item of items) {
    const line = document.createElement('p');
    line.className = 'browser-conflict-section-item';
    if (item.kind === 'structure') {
      const detail =
        item.reason === 'children'
          ? t('父卡有尚未处理的子卡，删除暂缓。')
          : item.reason === 'cycle'
            ? t('会形成层级环，已跳过')
            : t('两端结构不一致（类型或位置对不上）');
      line.textContent = t('结构冲突 · {0}', detail);
    } else if (item.kind === 'content') {
      line.textContent = t('卡片内容冲突 · {0} 个版本', item.versions.length);
    } else {
      line.textContent = t('排程冲突{0}', item.peer ? ' · ' + item.peer : '');
    }
    list.append(line);
  }
  section.append(list);
  return section;
}

export async function loadBrowserConflicts(host: BrowserConflictsHost): Promise<void> {
  const { items } = await window.reading.syncConflicts();
  const conflicts = new Map<string, SyncConflictItem[]>();
  for (const item of items) {
    const list = conflicts.get(item.nodeId);
    if (list) list.push(item);
    else conflicts.set(item.nodeId, [item]);
  }
  host.conflicts = conflicts;
}

async function conflictGroups(host: BrowserConflictsHost): Promise<ConflictGroup[]> {
  const groups: ConflictGroup[] = [];
  for (const [nodeId, items] of host.conflicts) {
    const row = host.nodes.get(nodeId);
    let title = row?.title || '';
    if (!title) {
      const content = items.find(item => item.kind === 'content');
      const structure = items.find(item => item.kind === 'structure');
      title = (structure?.title || content?.versions.map(version => version.value?.title).find(Boolean)) ?? '';
    }
    if (!title) {
      const note = await window.reading.request<Material | null>('get', { id: nodeId }).catch(() => null);
      title = note?.title || '';
    }
    groups.push({ nodeId, title: title || nodeId, items });
  }
  return groups;
}

export async function openBrowserConflict(host: BrowserConflictsHost, id: string): Promise<void> {
  if (!host.conflicts.get(id)?.length) return;
  const groups = await conflictGroups(host);
  if (!groups.length) return;
  const start = Math.max(
    0,
    groups.findIndex(group => group.nodeId === id),
  );
  showSyncConflicts(groups, start, {
    chooseContent: async (item, selected) => {
      await host.beforeQuery();
      const result = await window.reading.syncChooseContent(
        item.nodeId,
        item.versions.map(version => version.id),
        selected,
      );
      if (result.status === 'applied') {
        await host.contentChanged(item.nodeId);
        await host.reloadEdit(item.nodeId);
      }
      return result;
    },
    resolveStructure: async input => {
      await host.beforeQuery();
      return window.reading.syncResolveStructure(input);
    },
    discard: async (nodeId, heads) => {
      await host.beforeQuery();
      return window.reading.syncDiscardContent(nodeId, heads);
    },
    reload: async () => {
      await loadBrowserConflicts(host);
      return conflictGroups(host);
    },
    refresh: async () => host.refresh(),
  });
}
