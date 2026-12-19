/** 按指定删除版本核验落地结果。恢复只允许使用已归档删除的直接活父版本。 */
import { hasDeletionScheduleConflict, readDeletionEvents } from '../store';
import { bindTodoStart } from '../op-reducers';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { complexImageMarkers } from '../../core/complex-image-markers';
import { localContentAsset } from './content-assets';
import { hasImageMarker, inspectEditChoice } from './content-edit-choice';
import { confirmedChildren, type MovedChild } from './content-promotion';
import type { ContentJournal } from './content-journal';
import {
  contentVersionCandidates,
  isVersionId,
  makeContentVersion,
  validateContentVersion,
  type ContentVersion,
} from './content-versions';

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
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (restore !== undefined && typeof restore !== 'boolean') return null;
  const v = raw as ContentVersion;
  if (
    Object.keys(v).some(key => !['id', 'nodeId', 'parents', 'value', 'createdAt'].includes(key)) ||
    typeof v.nodeId !== 'string' ||
    !v.nodeId.trim() ||
    v.nodeId === 'folder:unfiled' ||
    v.value !== null ||
    !Array.isArray(v.parents) ||
    v.parents.length !== 1 ||
    !isVersionId(v.parents[0]) ||
    !isVersionId(v.id) ||
    !Number.isSafeInteger(v.createdAt) ||
    Number(v.createdAt) < 0 ||
    makeContentVersion(v.nodeId, v.parents, null).id !== v.id
  )
    return null;
  if (historyDigest !== undefined && !isVersionId(historyDigest)) return null;
  return { deletion: v, restore: restore === true, ...(historyDigest === undefined ? {} : { historyDigest }) };
}

type Journal = Pick<ContentJournal, 'readVersions' | 'inspect' | 'receive' | 'apply'>;

// 收到删除后可能已有别的设备送来新正文。只识别直接复原和沿用现有选项的裁决，
// 不把任意挂在删除下的改写当作原卡恢复，也不为回执自动应用这种改写。
function knownHead(
  journal: Journal,
  db: Parameters<typeof inspectEditChoice>[0],
  deletionId: string,
  parent: ContentVersion,
  head: ContentVersion,
) {
  if (head.id === deletionId) return true;
  if (!head.parents.includes(deletionId)) return false;
  let selected = parent.value;
  let mirror = false;
  if (head.parents.length === 2) {
    const [other] = journal.readVersions(head.parents.filter(id => id !== deletionId));
    if (
      !other?.value ||
      other.nodeId !== head.nodeId ||
      other.parents.length !== 1 ||
      other.value.kind !== parent.value?.kind
    )
      return false;
    // 同图单档也要看到真实选择，收到同形合并版本不能代替本机裁决。
    if (
      other.parents[0] !== parent.id ||
      hasImageMarker(other.value) ||
      (parent.value && hasImageMarker(parent.value))
    ) {
      const choice = inspectEditChoice(db, journal, parent, deletionId, other, head);
      if (!choice) return false;
      mirror = choice === 'mirror';
    }
    // 初始待办凭据不参与正文哈希。编辑沿用原起点，只能为新版本重新绑定校验值。
    const seed = parent.value?.todoStart;
    if (head.value && other.value.todoStart?.checksum !== (seed && bindTodoStart(other.id, seed).checksum))
      return false;
    selected = head.value === null ? null : other.value;
  } else if (head.parents.length !== 1) return false;
  const expected = makeContentVersion(head.nodeId, head.parents, selected);
  if (expected.id !== head.id || expected.value?.todoStart?.checksum !== head.value?.todoStart?.checksum) return false;
  return mirror ? 'mirror' : true;
}

// 删除也须保留可恢复的原件。同一文件不因重复引用或多档编辑而重复读盘。
function intactImages(db: Parameters<typeof localContentAsset>[0], value: NonNullable<ContentVersion['value']>) {
  if (!hasImageMarker(value)) return true;
  const markers = complexImageMarkers(value);
  if (!markers) return false;
  const ids = new Set(markers.flat().map(m => m.asset));
  if (!ids.size) return false;
  for (const id of ids) {
    const local = localContentAsset(db, id);
    if (!local || local.asset.size > 4 * 1024 * 1024 || !/^image\/(png|jpeg|webp)$/iu.test(local.asset.mime))
      return false;
    try {
      if (createHash('sha256').update(readFileSync(local.path)).digest('hex') !== id) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export type DeletionHistoryStatus = 'ok' | 'history_changed' | 'history_undone' | 'schedule_conflict';
type HistoryStore = Parameters<typeof readDeletionEvents>[0] & Parameters<typeof hasDeletionScheduleConflict>[0];

export function inspectDeletionHistory(db: HistoryStore, nodeId: string, expected: unknown): DeletionHistoryStatus {
  if (hasDeletionScheduleConflict(db, nodeId)) return 'schedule_conflict';
  const rows = readDeletionEvents(db, nodeId);
  if (rows.some(row => row.undone_at !== null)) return 'history_undone';
  if (expected === undefined) return rows.length === 0 ? 'ok' : 'history_changed';
  return createHash('sha256')
    .update(JSON.stringify(rows.map(row => row.event_id).sort()))
    .digest('hex') === expected
    ? 'ok'
    : 'history_changed';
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
    if (before !== 'deleted' || local()?.id !== deletionId || editing) {
      if (before === 'deleted' && local()?.id === deletionId && editing) {
        report.editing = true;
        report.reason = 'editing';
      }
      return report;
    }
    head = makeContentVersion(nodeId, [deletionId], parent.value, Date.now());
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
