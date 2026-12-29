/** 排程冲突的完整学习历史分页加载、双侧行装配与历史表格渲染。 */
import { getLocale, t } from '../../core/i18n';
import type { CardInfoHistoryRow } from '../../core/model';

export type ScheduleHistoryCategory = 'review' | 'todo';

export type OpRecord = {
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

export type HistoryDisplayRow = {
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
  /** 非记录行：整行合并单元格展示说明。 */
  note?: string;
};

/** `cardInfo` 的现有分页契约：按 offset 取下一页，`history` 为单页记录，`total` 为筛选后的总条数。 */
export type CardInfoHistoryRequest = (input: {
  id: string;
  category: ScheduleHistoryCategory;
  offset: number;
}) => Promise<{ history?: CardInfoHistoryRow[]; total?: number }>;

export type LocalHistoryResult = {
  rows: CardInfoHistoryRow[];
  total: number;
  complete: boolean;
  error?: string;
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

const fmtNum = (n?: number) => (typeof n === 'number' && Number.isFinite(n) ? String(Number(n.toFixed(2))) : '');

const fmtIntervalDays = (days?: number | null) =>
  typeof days === 'number' && Number.isFinite(days)
    ? days >= 1
      ? t('{0} 天', fmtNum(days))
      : t('{0} 分', fmtNum(days * 1440))
    : '—';

const fmtDifficulty = (d?: number | null) =>
  typeof d === 'number' && Number.isFinite(d) ? `${fmtNum(((d - 1) / 9) * 100)}%` : '';

export function parseJson(raw?: string): ParsedState | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as ParsedState) : null;
  } catch {
    return null;
  }
}

export function ratingName(rating?: number | null): string {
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

export function stageBadge(state?: number, stage?: string): { text: string; style: string } {
  if (stage === 'new' || state === 0) return { text: t('新卡'), style: 'is-new' };
  if (stage === 'learning' || state === 1) return { text: t('学习'), style: 'is-learn' };
  if (stage === 'review' || state === 2) return { text: t('复习'), style: 'is-review' };
  if (stage === 'relearning' || state === 3) return { text: t('重新学习'), style: 'is-relearn' };
  return { text: stage || '—', style: 'is-event' };
}

export function todoActionName(action?: string | null): string {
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

export function opToHistoryRow(
  op: OpRecord | null | undefined,
  category: ScheduleHistoryCategory,
): HistoryDisplayRow | null {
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

export function cardInfoRowToDisplay(row: CardInfoHistoryRow, diverged: boolean): HistoryDisplayRow {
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

export function historyNoteRow(note: string): HistoryDisplayRow {
  return {
    id: '',
    at: null,
    categoryText: '',
    typeText: '',
    typeStyle: '',
    ratingText: '',
    intervalText: '',
    difficultyText: '',
    dueText: '',
    statusText: '',
    opText: '',
    undone: false,
    diverged: false,
    note,
  };
}

/** 按 `cardInfo` 现有 offset 分页契约顺序取完完整学习历史，不以固定条数截断。 */
export async function loadLocalHistory(
  request: CardInfoHistoryRequest,
  nodeId: string,
  category: ScheduleHistoryCategory,
  label = t('本机'),
): Promise<LocalHistoryResult> {
  const rows: CardInfoHistoryRow[] = [];
  const seen = new Set<string>();
  let total = 0;
  let offset = 0;
  let complete = false;
  let error: string | undefined;
  try {
    do {
      const before = rows.length;
      const page = await request({ id: nodeId, category, offset });
      const history = Array.isArray(page?.history) ? page.history : [];
      const reported = Number(page?.total);
      total = Number.isFinite(reported) ? Math.max(0, Math.floor(reported)) : rows.length + history.length;
      for (const row of history) {
        const key = `${row.category}:${row.id}:${row.at}`;
        if (seen.has(key)) continue;
        seen.add(key);
        rows.push(row);
      }
      const next = offset + history.length;
      if (history.length === 0) {
        complete = rows.length >= total;
        break;
      }
      if (next <= offset || before === rows.length) {
        error = t('{0}学习历史分页没有前进，已停止加载。', label);
        break;
      }
      offset = next;
      if (offset >= total) {
        complete = rows.length >= total;
        break;
      }
    } while (offset < total);
  } catch (reason) {
    error = reason instanceof Error ? reason.message : String(reason);
  }
  const finalTotal = Math.max(total, rows.length);
  if (!complete && !error) error = t('{0}学习历史未完整加载（已取 {1} / 共 {2} 条）。', label, rows.length, finalTotal);
  return { rows, total: finalTotal, complete, error };
}

export type ScheduleHistorySources = {
  category: ScheduleHistoryCategory;
  detail?: { incoming?: OpRecord; local?: OpRecord };
  localHistory: readonly CardInfoHistoryRow[];
  /** 对端当前学习历史；未提供表示尚未取得，右列只保留对端冲突操作。 */
  peerHistory?: readonly CardInfoHistoryRow[];
};

export type ScheduleHistoryAssembly = {
  localTop: HistoryDisplayRow | null;
  incomingTop: HistoryDisplayRow | null;
  left: HistoryDisplayRow[];
  right: HistoryDisplayRow[];
};

/**
 * 装配左右两列：左列为本机冲突操作加完整本机学习历史；右列为对端冲突操作，
 * 取得对端当前历史后追加对端记录，与本机相同的记录视为共同历史不着色，其余标红。
 * 不把本机记录冒充为对端共同历史。
 */
export function assembleScheduleRows({
  category,
  detail,
  localHistory,
  peerHistory,
}: ScheduleHistorySources): ScheduleHistoryAssembly {
  const localTop = opToHistoryRow(detail?.local, category);
  const incomingTop = opToHistoryRow(detail?.incoming, category);
  const times = [detail?.local?.reviewedAt, detail?.incoming?.reviewedAt].filter(
    (v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0,
  );
  const divergeAt = times.length ? Math.min(...times) : Number.POSITIVE_INFINITY;
  const topIds = new Set([detail?.local?.id, detail?.incoming?.id].filter(Boolean));
  // 事件号相同也可能发生过撤销，须按完整记录双向比较。
  const signature = (row: CardInfoHistoryRow) =>
    JSON.stringify([
      row.id,
      row.at,
      row.category,
      row.kind,
      row.groupId,
      row.label,
      row.rating,
      row.type,
      row.intervalDays,
      row.stability,
      row.difficulty,
      row.seconds,
      row.undone,
    ]);
  const peerKeys = peerHistory && new Set(peerHistory.map(signature));
  const extra: HistoryDisplayRow[] = [];
  const shared: HistoryDisplayRow[] = [];
  for (const row of localHistory) {
    if (topIds.has(row.id)) continue;
    if (peerKeys ? !peerKeys.has(signature(row)) : row.at >= divergeAt) extra.push(cardInfoRowToDisplay(row, true));
    else shared.push(cardInfoRowToDisplay(row, false));
  }
  const right: HistoryDisplayRow[] = incomingTop ? [incomingTop] : [];
  if (peerHistory) {
    const localIds = new Set(localHistory.map(signature));
    const peerExtra: HistoryDisplayRow[] = [];
    const peerShared: HistoryDisplayRow[] = [];
    for (const row of peerHistory) {
      if (topIds.has(row.id)) continue;
      const common = localIds.has(signature(row));
      (common ? peerShared : peerExtra).push(cardInfoRowToDisplay(row, !common));
    }
    right.push(...peerExtra, ...peerShared);
  }
  return {
    localTop,
    incomingTop,
    left: [...(localTop ? [localTop] : []), ...extra, ...shared],
    right,
  };
}

export function fillScheduleTable(
  tbody: HTMLElement,
  rows: HistoryDisplayRow[],
  otherTop: HistoryDisplayRow | null,
  category: ScheduleHistoryCategory,
  sideClass: 'is-local-diff' | 'is-remote-diff',
) {
  const columnCount = category === 'review' ? 7 : 6;
  tbody.replaceChildren();
  if (!rows.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = columnCount;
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
    if (r.note !== undefined) {
      tr.className = 'sync-history-note-row';
      const td = document.createElement('td');
      td.colSpan = columnCount;
      td.className = 'sync-history-empty-cell';
      td.textContent = r.note;
      tr.append(td);
      tbody.append(tr);
      return;
    }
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

export function buildSchedulePane(
  headingText: string,
  category: ScheduleHistoryCategory,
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
