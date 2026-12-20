/** 将排程冲突渲染为双侧历史表对比视图（仅在差异处标色），并转发内容对比入口。 */
import { getLocale, t } from '../../core/i18n';
import type { CardInfoHistoryRow, CardInfoPayload, SyncConflictItem } from '../../core/model';

export { renderContentCompare } from './sync-conflicts-content';

type ScheduleItem = Extract<SyncConflictItem, { kind: 'schedule' }>;

type OpRecord = {
  id?: string;
  kind?: string;
  reviewedAt?: number;
  rating?: number | null;
  action?: string | null;
  afterState?: string;
  beforeState?: string;
  undoneAt?: number | null;
};

type ParsedState = {
  state?: number;
  stage?: string;
  due?: number;
  dueAt?: number;
  due_at?: number;
  stability?: number;
  difficulty?: number;
  reps?: number;
  lapses?: number;
  intervalDays?: number;
  interval_days?: number;
  intervalMs?: number;
  readCount?: number;
  paused?: boolean;
  suspended?: boolean;
  done?: boolean;
};

type HistoryDisplayRow = {
  id: string;
  at: number | null;
  categoryText: string;
  typeText: string;
  typeStyle: string;
  ratingText: string;
  intervalText: string;
  difficultyText: string;
  dueText: string;
  statusText: string;
  opText: string;
  undone: boolean;
  diverged: boolean;
};

const fmtShortTime = (at?: number | null) =>
  at && Number.isFinite(at) && at > 0
    ? new Date(at).toLocaleString(getLocale(), {
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      })
    : '—';

const fmtNum = (n?: number | null) => (typeof n === 'number' && Number.isFinite(n) ? String(Number(n.toFixed(2))) : '');

const fmtIntervalDays = (days?: number | null) => {
  if (typeof days !== 'number' || !Number.isFinite(days)) return '—';
  return days >= 1 ? t('{0} 天', fmtNum(days)) : t('{0} 分', fmtNum(days * 1440));
};

const fmtDifficulty = (d?: number | null) =>
  typeof d === 'number' && Number.isFinite(d) ? `${fmtNum(((d - 1) / 9) * 100)}%` : '—';

function parseJson(raw?: string): ParsedState | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as ParsedState) : null;
  } catch {
    return null;
  }
}

function ratingName(rating?: number | null): string {
  switch (rating) {
    case 1:
      return t('重来');
    case 2:
      return t('困难');
    case 3:
      return t('良好');
    case 4:
      return t('简单');
    default:
      return rating != null ? String(rating) : t('未知');
  }
}

function stageBadge(state?: number, stage?: string): { text: string; style: string } {
  if (stage === 'new' || state === 0) return { text: t('新卡'), style: 'is-new' };
  if (stage === 'learning' || state === 1) return { text: t('学习'), style: 'is-learn' };
  if (stage === 'review' || state === 2) return { text: t('复习'), style: 'is-review' };
  if (stage === 'relearning' || state === 3) return { text: t('重新学习'), style: 'is-relearn' };
  return { text: stage || '—', style: 'is-event' };
}

function todoActionName(action?: string | null): string {
  const map: Record<string, string> = {
    read: t('读完'),
    later: t('稍后'),
    pending: t('置于末尾'),
    easy: t('简单'),
    done: t('完成'),
    dismiss: t('完成'),
    pause: t('暂停'),
    resume: t('恢复'),
    bury: t('搁置'),
    enroll: t('加入复习'),
    unenroll: t('退回待办'),
  };
  return action ? map[action] || action : t('排程调整');
}

export function scheduleCategory(item: ScheduleItem): 'review' | 'todo' {
  const detail = item.detail as { incoming?: OpRecord; local?: OpRecord } | undefined;
  const kind = detail?.incoming?.kind ?? detail?.local?.kind;
  return kind === 'reading' ? 'todo' : 'review';
}

function opToHistoryRow(op: OpRecord | null | undefined, category: 'review' | 'todo'): HistoryDisplayRow | null {
  if (!op) return null;
  const state = parseJson(op.afterState);
  const due = state?.due ?? state?.dueAt ?? state?.due_at ?? null;
  const rawDays =
    state?.intervalDays ??
    state?.interval_days ??
    (typeof state?.intervalMs === 'number' ? state.intervalMs / 86_400_000 : null) ??
    (category === 'review' && typeof state?.stability === 'number' ? state.stability : null);
  const badge =
    category === 'review'
      ? stageBadge(state?.state, state?.stage)
      : { text: todoActionName(op.action), style: 'is-event' };
  const opText =
    category === 'review'
      ? op.rating != null
        ? `${t('复习评分')} · ${ratingName(op.rating)}`
        : t('复习评分')
      : `${t('待办操作')} · ${todoActionName(op.action)}`;
  const statusParts: string[] = [];
  if (op.undoneAt) statusParts.push(t('已撤销'));
  if (state?.paused || state?.suspended) statusParts.push(t('已暂停'));
  if (state?.done) statusParts.push(t('已完成'));
  if (category === 'todo' && typeof state?.readCount === 'number') statusParts.push(t('阅读 {0} 次', state.readCount));
  return {
    id: op.id || `${op.kind || category}:${op.reviewedAt || 0}`,
    at: op.reviewedAt ?? null,
    categoryText: category === 'review' ? t('复习记录') : t('待办记录'),
    typeText: badge.text,
    typeStyle: badge.style,
    ratingText: category === 'review' && [1, 2, 3, 4].includes(Number(op.rating)) ? String(op.rating) : '—',
    intervalText: fmtIntervalDays(rawDays),
    difficultyText: fmtDifficulty(state?.difficulty),
    dueText: due ? fmtShortTime(due) : '—',
    statusText: statusParts.join(' · '),
    opText,
    undone: Boolean(op.undoneAt),
    diverged: true,
  };
}

function cardInfoRowToDisplay(row: CardInfoHistoryRow, diverged: boolean): HistoryDisplayRow {
  const catMap = { review: t('复习记录'), todo: t('待办记录'), operation: t('操作记录') } as const;
  const review = row.kind === 'review';
  const badge = review ? stageBadge(row.type ?? undefined) : { text: row.label || t('排程变更'), style: 'is-event' };
  const opText = review
    ? row.rating != null
      ? `${t('复习评分')} · ${ratingName(row.rating)}`
      : t('复习评分')
    : row.label || t('排程变更');
  return {
    id: row.id,
    at: row.at,
    categoryText: catMap[row.category] ?? t('操作记录'),
    typeText: badge.text,
    typeStyle: badge.style,
    ratingText: review && [1, 2, 3, 4].includes(Number(row.rating)) ? String(row.rating) : '—',
    intervalText: fmtIntervalDays(row.intervalDays),
    difficultyText: fmtDifficulty(row.difficulty),
    dueText: '—',
    statusText: row.undone ? t('已撤销') : '',
    opText,
    undone: row.undone,
    diverged,
  };
}

function fillScheduleTable(
  tbody: HTMLElement,
  rows: HistoryDisplayRow[],
  otherTop: HistoryDisplayRow | null,
  category: 'review' | 'todo',
  sideClass: 'is-local-diff' | 'is-remote-diff',
) {
  tbody.replaceChildren();
  if (!rows.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = category === 'review' ? 7 : 6;
    td.className = 'sync-history-empty-cell';
    td.textContent = t('无排程历史记录');
    tr.append(td);
    tbody.append(tr);
    return;
  }
  const makeCell = (text: string, diffCell = false) => {
    const td = document.createElement('td');
    td.textContent = text;
    if (diffCell) td.className = 'is-cell-diff';
    return td;
  };
  rows.forEach((r, idx) => {
    const tr = document.createElement('tr');
    const classes: string[] = [];
    if (r.diverged) classes.push('is-diverged', sideClass);
    if (r.undone) classes.push('is-undone');
    if (classes.length) tr.className = classes.join(' ');
    const cmp = idx === 0 && r.diverged ? otherTop : null;
    const typeTd = document.createElement('td');
    const badge = document.createElement('span');
    badge.className = `card-type ${r.typeStyle}`;
    badge.textContent = r.typeText;
    typeTd.append(badge);
    if (cmp && cmp.typeText !== r.typeText) typeTd.className = 'is-cell-diff';
    if (category === 'review') {
      tr.append(
        makeCell(fmtShortTime(r.at), Boolean(cmp && fmtShortTime(cmp.at) !== fmtShortTime(r.at))),
        makeCell(r.categoryText),
        typeTd,
        makeCell(r.ratingText, Boolean(cmp && cmp.ratingText !== r.ratingText)),
        makeCell(r.intervalText, Boolean(cmp && cmp.intervalText !== r.intervalText)),
        makeCell(r.difficultyText, Boolean(cmp && cmp.difficultyText !== r.difficultyText)),
        makeCell(r.opText, Boolean(cmp && cmp.opText !== r.opText)),
      );
    } else {
      tr.append(
        makeCell(fmtShortTime(r.at), Boolean(cmp && fmtShortTime(cmp.at) !== fmtShortTime(r.at))),
        makeCell(r.categoryText),
        makeCell(r.opText, Boolean(cmp && cmp.opText !== r.opText)),
        makeCell(r.intervalText, Boolean(cmp && cmp.intervalText !== r.intervalText)),
        makeCell(r.dueText, Boolean(cmp && cmp.dueText !== r.dueText)),
        makeCell(r.statusText || '—', Boolean(cmp && (cmp.statusText || '—') !== (r.statusText || '—'))),
      );
    }
    tbody.append(tr);
  });
}

function buildSchedulePane(
  headingText: string,
  category: 'review' | 'todo',
  button?: HTMLButtonElement,
): { pane: HTMLElement; tbody: HTMLElement } {
  const pane = document.createElement('div');
  pane.className = 'sync-compare-pane';
  const head = document.createElement('div');
  head.className = 'sync-compare-pane-head';
  const title = document.createElement('strong');
  title.textContent = headingText;
  head.append(title);
  const scroll = document.createElement('div');
  scroll.className = 'sync-history-table-wrap';
  const table = document.createElement('table');
  table.className = 'sync-history-table';
  const thead = document.createElement('thead');
  const hrow = document.createElement('tr');
  const cols =
    category === 'review'
      ? [t('日期'), t('类别'), t('类型'), t('评价'), t('间隔'), 'D', t('操作')]
      : [t('日期'), t('类别'), t('操作'), t('间隔'), t('下次到期'), t('状态')];
  for (const name of cols) {
    const th = document.createElement('th');
    th.textContent = name;
    hrow.append(th);
  }
  thead.append(hrow);
  const tbody = document.createElement('tbody');
  table.append(thead, tbody);
  scroll.append(table);
  pane.append(head, scroll);
  if (button) {
    const foot = document.createElement('div');
    foot.className = 'sync-compare-pane-foot';
    foot.append(button);
    pane.append(foot);
  }
  return { pane, tbody };
}

export function renderScheduleCompare(
  item: ScheduleItem,
  buttons: { local?: HTMLButtonElement; incoming?: HTMLButtonElement },
): HTMLElement {
  const wrap = document.createElement('div');
  const category = scheduleCategory(item);
  const detail = item.detail as { incoming?: OpRecord; local?: OpRecord } | undefined;
  const localTop = opToHistoryRow(detail?.local, category);
  const incomingTop = opToHistoryRow(detail?.incoming, category);

  const left = buildSchedulePane(t('本机排程历史'), category, buttons.local);
  const right = buildSchedulePane(
    item.peer ? t('对端排程历史（{0}）', item.peer) : t('对端排程历史'),
    category,
    buttons.incoming,
  );
  fillScheduleTable(left.tbody, localTop ? [localTop] : [], incomingTop, category, 'is-local-diff');
  fillScheduleTable(right.tbody, incomingTop ? [incomingTop] : [], localTop, category, 'is-remote-diff');

  const grid = document.createElement('div');
  grid.className = 'sync-compare-grid';
  grid.append(left.pane, right.pane);
  wrap.append(grid);

  const loadInfo = (
    window.reading as { cardInfo?: (input: { id: string; category: string }) => Promise<CardInfoPayload> } | undefined
  )?.cardInfo;
  if (typeof loadInfo === 'function') {
    const filterCat = category === 'review' ? 'review' : 'todo';
    void loadInfo({ id: item.nodeId, category: filterCat })
      .then(info => {
        if (!left.tbody.isConnected || !right.tbody.isConnected) return;
        const times = [detail?.local?.reviewedAt, detail?.incoming?.reviewedAt].filter(
          (v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0,
        );
        const divergeAt = times.length ? Math.min(...times) : Number.POSITIVE_INFINITY;
        const localIds = new Set([detail?.local?.id, detail?.incoming?.id].filter(Boolean));
        const shared: HistoryDisplayRow[] = [];
        const localExtra: HistoryDisplayRow[] = [];
        for (const h of (info?.history ?? []).slice(0, 20)) {
          if (localIds.has(h.id)) continue;
          if (detail?.local?.reviewedAt && h.at === detail.local.reviewedAt) continue;
          if (h.at >= divergeAt) localExtra.push(cardInfoRowToDisplay(h, true));
          else shared.push(cardInfoRowToDisplay(h, false));
        }
        const leftRows = [...(localTop ? [localTop] : []), ...localExtra, ...shared];
        const rightRows = [...(incomingTop ? [incomingTop] : []), ...shared];
        fillScheduleTable(left.tbody, leftRows, incomingTop, category, 'is-local-diff');
        fillScheduleTable(right.tbody, rightRows, localTop, category, 'is-remote-diff');
      })
      .catch(() => {});
  }

  const rawDetails = document.createElement('details');
  rawDetails.className = 'sync-raw-details';
  const rawSummary = document.createElement('summary');
  rawSummary.textContent = t('查看原始排程数据');
  const record = document.createElement('pre');
  record.className = 'sync-conflict-detail';
  record.textContent = JSON.stringify(
    { 文件: item.file, 记录: item.detail ?? null, 选择分歧: item.dispute ?? undefined },
    (key, value) => {
      if (
        typeof value === 'string' &&
        ['beforeState', 'afterState', 'incomingState', 'localState', 'details'].includes(key)
      ) {
        try {
          return JSON.parse(value);
        } catch {
          return value;
        }
      }
      return value;
    },
    2,
  );
  rawDetails.append(rawSummary, record);
  wrap.append(rawDetails);
  return wrap;
}
