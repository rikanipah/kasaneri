/** 复习牌组与体系文件夹的直属卡片遍历整理控制条。 */
import { t } from '../../core/i18n';
import type { ChildrenPage, TreeNode, ZoneKind } from '../../core/model';

export type ZoneTriageOptions = {
  request: <T>(action: string, payload?: unknown) => Promise<T>;
  enqueue: (action: () => Promise<void>) => Promise<void>;
  ask: (title: string, initial: string, description?: string) => Promise<string | null>;
  open: (id: string) => Promise<void>;
  save: () => Promise<void>;
  changed: (revealId?: string) => Promise<void>;
  message: (text: string) => void;
  beforeStart?: () => Promise<void>;
  recordUndo?: (entry: { run: (applied: () => void) => Promise<void> }) => void;
};

export type ZoneTriageTarget = { id: string; title: string; path: string };

export type ZoneTriageController = {
  start: (container: Pick<TreeNode, 'id' | 'title'>) => Promise<void>;
  stop: () => void;
  syncCard: (cardId: string | null) => void;
  refreshContainers: () => Promise<void>;
  refreshQueue: () => Promise<void>;
  isActive: () => boolean;
};

export function buildContainerTargets(containers: readonly TreeNode[], excludeId: string): ZoneTriageTarget[] {
  const byId = new Map(containers.map(item => [item.id, item]));
  const children = new Map<string | null, TreeNode[]>();
  for (const item of containers) {
    const parent = item.parentId && byId.has(item.parentId) ? item.parentId : null;
    const list = children.get(parent);
    if (list) list.push(item);
    else children.set(parent, [item]);
  }
  const ordered: ZoneTriageTarget[] = [];
  const pathOf = (item: TreeNode): string => {
    const parts: string[] = [];
    const seen = new Set<string>();
    let current: TreeNode | undefined = item;
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      parts.push(current.title);
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    return parts.reverse().join(' / ');
  };
  const visit = (parentId: string | null) => {
    const list = children.get(parentId);
    if (!list) return;
    for (const item of list) {
      if (item.id !== excludeId) ordered.push({ id: item.id, title: item.title, path: pathOf(item) });
      visit(item.id);
    }
  };
  visit(null);
  return ordered;
}

export function filterContainerTargets(targets: readonly ZoneTriageTarget[], query: string): ZoneTriageTarget[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...targets];
  return targets.filter(item => item.path.toLowerCase().includes(needle));
}

export function pushRecentTarget(recent: readonly string[], targetId: string, limit = 3): string[] {
  return [targetId, ...recent.filter(id => id !== targetId)].slice(0, limit);
}

export function mountZoneTriage(zone: ZoneKind, host: HTMLElement, options: ZoneTriageOptions): ZoneTriageController {
  const review = zone === 'review';
  let active = false;
  let containerId = '';
  let containerTitle = '';
  let queue: string[] = [];
  let index = 0;
  let containers: TreeNode[] = [];
  let recentTargets: string[] = [];
  let filter = '';
  let selectedTargetId: string | null = null;

  host.hidden = true;
  host.replaceChildren();

  const progress = document.createElement('span');
  progress.className = 'triage-progress';
  progress.dataset.role = 'triage-progress';

  const recentHost = document.createElement('div');
  recentHost.className = 'triage-recent';
  recentHost.dataset.role = 'triage-recent';

  const picker = document.createElement('div');
  picker.className = 'triage-picker';

  const filterInput = document.createElement('input');
  filterInput.type = 'search';
  filterInput.className = 'triage-filter';
  filterInput.dataset.role = 'triage-filter';
  filterInput.autocomplete = 'off';
  filterInput.spellcheck = false;
  filterInput.placeholder = t('按路径搜索目标…');
  filterInput.setAttribute('aria-label', t('按路径搜索目标'));

  const targetSelect = document.createElement('select');
  targetSelect.className = 'triage-target';
  targetSelect.dataset.role = 'triage-target';
  targetSelect.setAttribute('aria-label', t(review ? '目标牌组' : '目标体系文件夹'));

  const moveButton = document.createElement('button');
  moveButton.type = 'button';
  moveButton.className = 'triage-btn primary';
  moveButton.dataset.action = 'move-next';
  moveButton.textContent = t('移入并下一张');

  const createButton = document.createElement('button');
  createButton.type = 'button';
  createButton.className = 'triage-btn';
  createButton.dataset.action = 'create-move';
  createButton.textContent = t(review ? '新建牌组并移入' : '新建文件夹并移入');

  picker.append(filterInput, targetSelect, moveButton, createButton);

  const nav = document.createElement('div');
  nav.className = 'triage-nav';

  const prevButton = document.createElement('button');
  prevButton.type = 'button';
  prevButton.className = 'triage-btn';
  prevButton.dataset.action = 'prev';
  prevButton.textContent = t('上一张');

  const keepButton = document.createElement('button');
  keepButton.type = 'button';
  keepButton.className = 'triage-btn';
  keepButton.dataset.action = 'keep';
  keepButton.textContent = t('保留');

  const exitButton = document.createElement('button');
  exitButton.type = 'button';
  exitButton.className = 'triage-btn';
  exitButton.dataset.action = 'exit';
  exitButton.textContent = t('退出遍历');

  nav.append(prevButton, keepButton, exitButton);
  host.append(progress, recentHost, picker, nav);

  const allTargets = () => buildContainerTargets(containers, containerId);

  const renderTargets = () => {
    const targets = allTargets();
    const byId = new Map(targets.map(item => [item.id, item]));
    const visible = filterContainerTargets(targets, filter);
    if (!selectedTargetId || !visible.some(item => item.id === selectedTargetId)) {
      selectedTargetId = visible[0]?.id ?? null;
    }
    targetSelect.replaceChildren();
    if (visible.length) {
      for (const item of visible) {
        const option = document.createElement('option');
        option.value = item.id;
        option.textContent = item.path;
        option.selected = item.id === selectedTargetId;
        targetSelect.append(option);
      }
      targetSelect.disabled = false;
    } else {
      const empty = document.createElement('option');
      empty.value = '';
      empty.textContent = t(filter.trim() ? '无匹配目标' : '暂无其他目标');
      targetSelect.append(empty);
      targetSelect.disabled = true;
    }
    moveButton.disabled = !selectedTargetId;

    recentHost.replaceChildren();
    const shownRecent = recentTargets.map(id => byId.get(id)).filter((item): item is ZoneTriageTarget => Boolean(item));
    recentHost.hidden = shownRecent.length === 0;
    for (const item of shownRecent) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'triage-chip';
      chip.dataset.targetId = item.id;
      chip.textContent = item.title;
      chip.title = item.path;
      chip.onclick = () => void options.enqueue(() => moveCurrentTo(item.id));
      recentHost.append(chip);
    }
  };

  const render = () => {
    if (!active || !queue.length) {
      host.hidden = true;
      return;
    }
    host.hidden = false;
    progress.textContent = t('{0} {1} / {2}', containerTitle, index + 1, queue.length);
    prevButton.disabled = index <= 0;
    renderTargets();
  };

  const stop = () => {
    active = false;
    containerId = '';
    containerTitle = '';
    queue = [];
    index = 0;
    filter = '';
    filterInput.value = '';
    host.hidden = true;
  };

  const loadDirectCards = async (parentId: string): Promise<string[]> => {
    const cards: string[] = [];
    let cursor: ChildrenPage['cursor'] = null;
    while (true) {
      const page: ChildrenPage = await options.request<ChildrenPage>('zoneChildren', {
        zone,
        parentId,
        cursor,
        limit: 250,
      });
      for (const item of page.items) {
        if (item.kind !== 'folder') cards.push(item.id);
      }
      if (!page.cursor) break;
      cursor = page.cursor;
    }
    return cards;
  };

  const loadContainers = async () => {
    containers = await options.request<TreeNode[]>('zoneContainers', { zone });
  };

  const finish = (title: string) => {
    stop();
    options.message(t('「{0}」遍历整理完成。', title));
  };

  const openValidAt = async (startIndex: number, direction: -1 | 1 = 1): Promise<void> => {
    const title = containerTitle;
    const previous = queue[index];
    index = startIndex;
    while (index >= 0 && index < queue.length) {
      const cardId = queue[index]!;
      const [alive, path] = await Promise.all([
        options.request<unknown>('get', { id: cardId }).catch(() => null),
        options.request<TreeNode[]>('zonePath', { zone, id: cardId }).catch(() => [] as TreeNode[]),
      ]);
      if (alive && path.at(-1)?.parentId === containerId) {
        render();
        await options.open(cardId);
        return;
      }
      queue.splice(index, 1);
      if (direction === -1) index--;
    }
    if (direction === -1 && previous) {
      index = queue.indexOf(previous);
      if (index >= 0) {
        render();
        return;
      }
    }
    finish(title);
  };

  const moveCurrentTo = async (targetId: string, createdIds: string[] = []) => {
    if (!active || !targetId || targetId === containerId) return;
    const cardId = queue[index];
    if (!cardId) return;
    const originId = containerId,
      originTitle = containerTitle,
      movedAt = index;
    await options.save();
    await options.request('zoneMoveCards', { zone, cardIds: [cardId], containerId: targetId });
    recentTargets = pushRecentTarget(recentTargets, targetId);
    queue.splice(index, 1);
    options.recordUndo?.({
      run: async applied => {
        await options.save();
        await options.request('zoneMoveCards', { zone, cardIds: [cardId], containerId: originId });
        applied();
        try {
          for (const id of [...createdIds].reverse())
            await options.request('zoneRemoveContainer', { zone, id, onlyIfEmpty: true });
        } finally {
          await options.changed(cardId);
        }
        if (active && containerId === originId) {
          const at = Math.min(movedAt, queue.length);
          if (!queue.includes(cardId)) queue.splice(at, 0, cardId);
          index = queue.indexOf(cardId);
          render();
          await options.open(cardId);
        }
      },
    });
    await options.changed();
    if (index >= queue.length) {
      finish(originTitle);
      return;
    }
    await openValidAt(index);
  };

  const createAndMove = async () => {
    if (!active || !queue[index]) return;
    const label = review ? '新建牌组（可用 / 建子牌组）' : '新建体系文件夹（可用 / 建子文件夹）';
    const raw = await options.ask(t(label), '');
    if (!raw) return;
    const segments = raw
      .split(/::|\//)
      .map(part => part.trim())
      .filter(Boolean);
    if (!segments.length) return;
    await loadContainers();
    const list = [...containers];
    let parentId: string | null = null;
    let id = '';
    const createdIds: string[] = [];
    for (const name of segments) {
      const existing = list.find(item => (item.parentId ?? null) === parentId && item.title === name);
      if (existing) {
        parentId = existing.id;
        id = existing.id;
      } else {
        id = await options.request<string>('zoneCreateContainer', { zone, title: name, parentId });
        createdIds.push(id);
        list.push({
          id,
          parentId,
          folderId: null,
          priority: null,
          sourceId: null,
          kind: 'folder',
          title: name,
          position: 0,
          hasChildren: false,
        });
        parentId = id;
      }
    }
    if (!id || id === containerId) {
      if (createdIds.length) await options.changed();
      return;
    }
    await loadContainers();
    selectedTargetId = id;
    filter = '';
    filterInput.value = '';
    await moveCurrentTo(id, createdIds);
  };

  const step = async (delta: -1 | 1) => {
    if (!active) return;
    const next = index + delta;
    if (next < 0) return;
    const title = containerTitle;
    await options.save();
    if (next >= queue.length) {
      finish(title);
      return;
    }
    await openValidAt(next, delta);
  };

  filterInput.oninput = () => {
    filter = filterInput.value;
    renderTargets();
  };
  filterInput.onkeydown = event => {
    if (event.key === 'Escape' && filterInput.value) {
      event.preventDefault();
      event.stopPropagation();
      filter = '';
      filterInput.value = '';
      renderTargets();
    }
  };
  host.addEventListener('keydown', event => {
    if (event.key === '/' && document.activeElement !== filterInput) {
      event.preventDefault();
      filterInput.focus();
      filterInput.select();
    }
  });
  targetSelect.onchange = () => {
    selectedTargetId = targetSelect.value || null;
    moveButton.disabled = !selectedTargetId;
  };
  moveButton.onclick = () => {
    if (selectedTargetId) void options.enqueue(() => moveCurrentTo(selectedTargetId!));
  };
  createButton.onclick = () => void options.enqueue(createAndMove);
  prevButton.onclick = () => void options.enqueue(() => step(-1));
  keepButton.onclick = () => void options.enqueue(() => step(1));
  exitButton.onclick = () => stop();

  return {
    start: async container => {
      await options.beforeStart?.();
      const cards = await loadDirectCards(container.id);
      if (!cards.length) {
        options.message(t('「{0}」暂无待整理卡片。', container.title));
        return;
      }
      await loadContainers();
      const current = containers.find(item => item.id === container.id);
      active = true;
      containerId = container.id;
      containerTitle = current?.title ?? container.title;
      queue = cards;
      index = 0;
      filter = '';
      filterInput.value = '';
      const targets = allTargets();
      const targetIds = new Set(targets.map(item => item.id));
      selectedTargetId = recentTargets.find(id => targetIds.has(id)) ?? targets[0]?.id ?? null;
      render();
      await options.open(queue[0]);
    },
    stop,
    syncCard: cardId => {
      if (!active) return;
      if (!cardId) {
        stop();
        return;
      }
      if (queue[index] === cardId) return;
      const at = queue.indexOf(cardId);
      if (at >= 0) {
        index = at;
        render();
        return;
      }
      stop();
    },
    refreshQueue: async () => {
      if (!active) return;
      const previous = queue[index];
      const live = new Set(await loadDirectCards(containerId));
      const nextIndex = queue.slice(0, index).filter(id => live.has(id)).length;
      queue = queue.filter(id => live.has(id));
      if (live.has(previous)) {
        index = nextIndex;
        render();
        return;
      }
      await openValidAt(nextIndex);
    },
    refreshContainers: async () => {
      if (!active) return;
      await loadContainers();
      const current = containers.find(item => item.id === containerId);
      if (!current) {
        stop();
        return;
      }
      containerTitle = current.title;
      const valid = new Set(containers.map(item => item.id));
      recentTargets = recentTargets.filter(id => valid.has(id));
      render();
    },
    isActive: () => active,
  };
}
