/** 将排程冲突渲染为双侧历史表对比视图：本机列完整学习历史，对端列按需读取对端当前学习历史并标注差异。 */
import { t } from '../../core/i18n';
import type { CardInfoHistoryRow, CardInfoPayload, SyncConflictItem } from '../../core/model';
import {
  assembleScheduleRows,
  buildSchedulePane,
  type CardInfoHistoryRequest,
  fillScheduleTable,
  historyNoteRow,
  loadLocalHistory,
  type OpRecord,
  type ScheduleHistoryCategory,
} from './sync-conflicts-history';

export { renderContentCompare } from './sync-conflicts-content';

type ScheduleItem = Extract<SyncConflictItem, { kind: 'schedule' }>;

export function scheduleCategory(item: ScheduleItem): ScheduleHistoryCategory {
  const detail = item.detail as { incoming?: OpRecord; local?: OpRecord } | undefined;
  const kind = detail?.incoming?.kind ?? detail?.local?.kind;
  return kind === 'reading' ? 'todo' : 'review';
}

export function renderScheduleCompare(
  item: ScheduleItem,
  buttons: { local?: HTMLButtonElement; incoming?: HTMLButtonElement },
): HTMLElement {
  const wrap = document.createElement('div');
  const category = scheduleCategory(item);
  const detail = item.detail as { incoming?: OpRecord; local?: OpRecord } | undefined;

  const left = buildSchedulePane(t('本机排程历史'), category, buttons.local);
  const right = buildSchedulePane(
    item.peer ? t('对端排程历史（{0}）', item.peer) : t('对端排程历史'),
    category,
    buttons.incoming,
  );

  const leftStatus = document.createElement('p');
  leftStatus.className = 'preference-hint sync-history-status';
  left.pane.append(leftStatus);
  const rightStatus = document.createElement('p');
  rightStatus.className = 'preference-hint sync-history-status';
  right.pane.append(rightStatus);

  let localRows: CardInfoHistoryRow[] = [];
  let peerRows: CardInfoHistoryRow[] = [];
  let peerLoaded = false;
  let peerUnavailable = false;

  const paintLeft = (localHistory: CardInfoHistoryRow[]) => {
    localRows = localHistory;
    const assembled = assembleScheduleRows({ category, detail, localHistory });
    fillScheduleTable(left.tbody, assembled.left, assembled.incomingTop, category, 'is-local-diff');
  };
  paintLeft([]);

  const peerNote = () =>
    historyNoteRow(
      peerUnavailable
        ? t('对端当前学习历史接口不可用，本列仅显示该条对端冲突操作。')
        : t('对端当前学习历史未加载，本列仅显示该条对端冲突操作。'),
    );
  const paintRight = () => {
    const assembled = assembleScheduleRows({
      category,
      detail,
      localHistory: localRows,
      peerHistory: peerLoaded ? peerRows : undefined,
    });
    if (peerLoaded) fillScheduleTable(left.tbody, assembled.left, assembled.incomingTop, category, 'is-local-diff');
    const rows = peerLoaded ? assembled.right : [...assembled.right, peerNote()];
    fillScheduleTable(right.tbody, rows, assembled.localTop, category, 'is-remote-diff');
  };
  paintRight();

  type CardInfoHost = {
    cardInfo?: (input: { id: string; category: ScheduleHistoryCategory; offset: number }) => Promise<CardInfoPayload>;
    syncPeerCardHistory?: (input: {
      file: string;
      offset: number;
    }) => Promise<{ history?: CardInfoHistoryRow[]; total?: number }>;
  };
  const host = window.reading as CardInfoHost | undefined;
  const loadInfo = host?.cardInfo;
  const loadPeer = host?.syncPeerCardHistory;

  if (typeof loadInfo !== 'function') {
    leftStatus.textContent = t('本机学习历史接口不可用，仅显示冲突操作记录。');
  } else {
    const run = async () => {
      leftStatus.textContent = t('正在加载本机完整学习历史…');
      const request: CardInfoHistoryRequest = input => loadInfo(input);
      const result = await loadLocalHistory(request, item.nodeId, category);
      if (!left.tbody.isConnected) return;
      paintLeft(result.rows);
      paintRight();
      if (result.complete) {
        leftStatus.textContent = t('本机学习历史 {0} 条已全部加载。', result.rows.length);
        return;
      }
      leftStatus.textContent = t(
        '本机学习历史加载中断（已加载 {0} / 共 {1} 条）：{2}',
        result.rows.length,
        result.total,
        result.error || '',
      );
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.textContent = t('重试');
      retry.onclick = () => void run();
      leftStatus.append(retry);
    };
    void run();
  }

  if (typeof loadPeer !== 'function') {
    peerUnavailable = true;
    paintRight();
    rightStatus.textContent = t('对端当前学习历史接口不可用，本列仅显示该条对端冲突操作。');
  } else {
    const runPeer = async () => {
      rightStatus.textContent = t('正在按需加载对端当前学习历史…');
      const request: CardInfoHistoryRequest = input => loadPeer({ file: item.file, offset: input.offset });
      const result = await loadLocalHistory(request, item.file, category, t('对端'));
      if (!right.tbody.isConnected) return;
      peerRows = result.rows;
      peerLoaded = result.complete || result.rows.length > 0;
      paintRight();
      if (result.complete) {
        rightStatus.textContent = t('对端当前学习历史 {0} 条已全部加载。', result.rows.length);
        return;
      }
      rightStatus.textContent = result.rows.length
        ? t('对端学习历史加载中断（已加载 {0} / 共 {1} 条）：{2}', result.rows.length, result.total, result.error || '')
        : [t('对端当前学习历史未加载，本列仅显示该条对端冲突操作。'), result.error || ''].filter(Boolean).join(' ');
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.textContent = t('重试');
      retry.onclick = () => void runPeer();
      rightStatus.append(retry);
    };
    void runPeer();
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
  const grid = document.createElement('div');
  grid.className = 'sync-compare-grid';
  grid.append(left.pane, right.pane);
  wrap.append(grid, rawDetails);
  return wrap;
}
