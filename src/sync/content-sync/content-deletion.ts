/** 按指定删除版本核验落地结果。恢复只允许使用已归档删除的直接活父版本。 */
import { hasDeletionScheduleConflict, readDeletionEvents } from '../store';
import { callRustDomain } from '../../core/rust-core';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { localContentAsset } from './content-assets';
import { inspectEditChoice } from './content-edit-choice';
import { confirmedChildren, type MovedChild } from './content-promotion';
import type { ContentJournal } from './content-journal';
import { contentVersionCandidates, validateContentVersion, type ContentVersion } from './content-versions';

export type DeletionRequest = { deletion: ContentVersion; restore: boolean; historyDigest?: string };
export type DeletionReceiptReason =
  | 'editing'
  | 'children'
  | 'history_changed'
  | 'history_undone'
  | 'schedule_conflict'
  | 'content_fork';
export type DeletionReceipt = {
  nodeId: string;
  deletionId: string;
  status: 'applied' | 'pending' | 'conflict';
  headId: string | null;
  moved?: MovedChild[];
};

export function deletionRequest(raw: unknown, restore: unknown, historyDigest?: unknown): DeletionRequest | null {
  return callRustDomain<{ request: DeletionRequest | null }>('planContentDeletionRequest', {
    raw,
    restore,
    historyDigest,
  }).request;
}

type Journal = Pick<ContentJournal, 'readVersions' | 'inspect' | 'receive' | 'apply'>;
type HeadDecision = 'true' | 'false' | 'mirror' | 'needChoice';

// 收到删除后可能已有别的设备送来新正文。只识别直接复原和沿用现有选项的裁决，
// 不把任意挂在删除下的改写当作原卡恢复，也不为回执自动应用这种改写。
function knownHead(
  journal: Journal,
  db: Parameters<typeof inspectEditChoice>[0],
  deletionId: string,
  parent: ContentVersion,
  head: ContentVersion,
) {
  const dual = head.parents.length === 2;
  const other =
    dual && head.id !== deletionId && head.parents.includes(deletionId)
      ? (journal.readVersions(head.parents.filter(id => id !== deletionId))[0] ?? null)
      : null;
  const decide = (choice: 'local' | 'mirror' | false | null) =>
    callRustDomain<{ decision: HeadDecision }>('planContentDeletionHead', {
      deletionId,
      parent,
      head,
      other,
      choice,
    }).decision;
  let decision = decide(null);
  if (decision === 'needChoice') {
    if (!other) return false;
    decision = decide(inspectEditChoice(db, journal, parent, deletionId, other, head));
  }
  if (decision === 'true') return true;
  if (decision === 'mirror') return 'mirror';
  return false;
}

// 删除也须保留可恢复的原件。同一文件不因重复引用或多档编辑而重复读盘。
export function intactImages(db: Parameters<typeof localContentAsset>[0], value: NonNullable<ContentVersion['value']>) {
  const markers = callRustDomain<{ markers: { asset: string }[][] | null }>(
    'planContentComplexImageMarkers',
    {
      content: value.content,
      answer: value.answer,
      sourceId: value.sourceId,
      anchor: value.anchor,
    },
  ).markers;
  const ids = markers ? [...new Set(markers.flat().map(marker => marker.asset))] : [];
  const assets = ids.map(id => {
    const local = localContentAsset(db, id);
    if (!local) return { id, present: false, size: 0, mime: '', digest: null };
    let digest: string | null = null;
    try {
      digest = createHash('sha256').update(readFileSync(local.path)).digest('hex');
    } catch {
      digest = null;
    }
    return { id, present: true, size: local.asset.size, mime: local.asset.mime, digest };
  });
  return callRustDomain<{ ok: boolean }>('planContentDeletionImages', {
    content: value.content,
    answer: value.answer,
    markersValid: markers !== null,
    ids,
    assets,
  }).ok;
}

export type DeletionHistoryStatus = 'ok' | 'history_changed' | 'history_undone' | 'schedule_conflict';
type HistoryStore = Parameters<typeof readDeletionEvents>[0] & Parameters<typeof hasDeletionScheduleConflict>[0];

export function inspectDeletionHistory(db: HistoryStore, nodeId: string, expected: unknown): DeletionHistoryStatus {
  const conflict = hasDeletionScheduleConflict(db, nodeId);
  const rows = conflict ? [] : readDeletionEvents(db, nodeId);
  return callRustDomain<{ status: DeletionHistoryStatus }>('planContentDeletionHistory', {
    conflict,
    rows,
    hasExpected: expected !== undefined,
    expected: expected === undefined ? null : expected,
  }).status;
}

export function matchesDeletionHistory(db: HistoryStore, nodeId: string, expected: unknown) {
  return inspectDeletionHistory(db, nodeId, expected) === 'ok';
}

export function applyDeletion(
  journal: Journal,
  db: HistoryStore & {
    setSetting(key: `syncDeletionGuard:${string}`, value: { head: string; digest?: string }): void;
  } & Parameters<typeof confirmedChildren>[0] &
    Parameters<typeof inspectEditChoice>[0] &
    Parameters<typeof localContentAsset>[0],
  { deletion, restore, historyDigest }: DeletionRequest,
  editing: boolean,
  local: () => ContentVersion | null,
  capture: () => void,
) {
  const { nodeId, id: deletionId } = deletion;
  const receipt: DeletionReceipt = { nodeId, deletionId, status: 'pending', headId: null };
  const report: {
    receipt: DeletionReceipt;
    changed: boolean;
    editing: boolean;
    editMirrorId?: string;
    historyDigest?: string;
    reason?: DeletionReceiptReason;
  } = {
    receipt,
    changed: false,
    editing: false,
  };
  // 比对发生在 receive 之前。出现新事件、撤销或排程冲突时，不写入稍后可能被自动应用的删除版本。
  const historyStatus = inspectDeletionHistory(db, nodeId, historyDigest);
  if (historyStatus !== 'ok') {
    report.reason = historyStatus;
    return report;
  }
  if (historyDigest !== undefined) {
    report.historyDigest = historyDigest;
    if (editing) {
      report.editing = true;
      report.reason = 'editing';
      return report;
    }
  }
  const [parent] = journal.readVersions(deletion.parents);
  if (!parent?.value || parent.nodeId !== nodeId || parent.value.kind === 'folder') return report;
  validateContentVersion(parent);
  if (!contentVersionCandidates(nodeId, parent.parents, parent.value).includes(parent.id)) return report;
  const state = () => {
    const node = db.getNode(nodeId, true);
    if (!node) return 'missing';
    if (node.kind === 'folder') return 'folder';
    return db.getNode(nodeId) ? 'live' : 'deleted';
  };
  const before = state();
  if (before === 'missing' || before === 'folder' || !intactImages(db, parent.value)) return report;
  if (restore) {
    // 恢复请求不能代替删除投递，也不能用一条刚收到、尚未落地的删除来复活本机。
    if (!journal.readVersions([deletionId]).length) return report;
  } else journal.receive([deletion]);

  capture();
  const { heads, missing } = journal.inspect(nodeId);
  if (missing.length || !heads.length) return report;
  if (heads.length > 1) {
    receipt.status = 'conflict';
    report.reason = 'content_fork';
    return report;
  }
  let [head] = heads;
  if (head.value === null && head.parents.length === 1 && head.parents[0] === deletionId) {
    // 两次连续删除的拓扑不足以证明用户选择。只回报本机裁决，绝不借重试应用第二个删除。
    const moved = before === 'deleted' && confirmedChildren(db, journal, deletion, head);
    if (moved) {
      receipt.status = 'applied';
      receipt.headId = head.id;
      receipt.moved = moved;
    } else receipt.status = 'conflict';
    return report;
  }
  if (head.id === deletionId && restore) {
    const plan = callRustDomain<{ action: 'return' | 'editing' | 'create'; head?: ContentVersion }>(
      'planContentDeletionRestore',
      {
        nodeId,
        deletionId,
        parent,
        before,
        localId: before === 'deleted' ? (local()?.id ?? null) : null,
        editing,
        now: Date.now(),
      },
    );
    if (plan.action === 'editing') {
      report.editing = true;
      report.reason = 'editing';
      return report;
    }
    if (plan.action !== 'create' || !plan.head) return report;
    head = plan.head;
    journal.receive([head]);
  }
  // 只确认原删除、直接恢复或桌面已裁决的双亲版本。其他更长的链留给完整同步。
  const known = knownHead(journal, db, deletionId, parent, head);
  if (known !== true) {
    receipt.status = 'conflict';
    // 仅供其他设备核对已有裁决。未在本机选择的头不触发应用，也不单独确认删除。
    if (known === 'mirror' && !editing && local()?.id === head.id && state() === (head.value ? 'live' : 'deleted'))
      report.editMirrorId = head.id;
    return report;
  }
  const result = journal.apply(nodeId, editing);
  if (result.status === 'pending') {
    report.editing = result.reason === 'editing';
    if (result.reason === 'editing') report.reason = 'editing';
    else if (result.reason === 'children') report.reason = 'children';
    // 子卡移位和旧端编辑锁会延后应用。普通队列重试也必须满足原来的历史条件。
    if (!head.value) db.setSetting(`syncDeletionGuard:${nodeId}`, { head: head.id, digest: historyDigest });
  }
  if (result.status === 'conflict') {
    receipt.status = 'conflict';
    report.reason = 'content_fork';
  }
  if (result.status === 'applied' || result.status === 'current') {
    report.changed = result.status === 'applied';
    if (result.versionId === head.id && local()?.id === head.id && state() === (head.value ? 'live' : 'deleted')) {
      receipt.status = 'applied';
      receipt.headId = head.id;
    }
  }
  return report;
}
