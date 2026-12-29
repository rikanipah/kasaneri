/** 校验目录写入请求，并在事务内移动卡片及恢复顺序。 */
import { assertHoldBatchAllowed } from '../core/hold-guard';
import { t } from '../core/i18n';
import { readNameChange, restoreOptions, type NameChange } from './directory-move-names';
import type { Repository } from './database';
import { readAnchorSet, record, type AnchorSetRequest } from './contracts';
import type { Anchor, RelationRole } from '../core/model';
import { relatedSlot, recordMemoryEvent, recordRelatedRelation, saveRelatedHighlight } from '../sync/op-reducers';
import { moveCancelCheck, type MoveCancelCheck } from './directory-moves-cancel';

type ParentId = string | null;
type Move = { id: string; parentId: ParentId };
type OrderChange = ReturnType<Repository['placeSiblings']>[number];
type ConvertedRelationBefore = {
  existed: boolean;
  sourceId: string | null;
  anchor: string | null;
  role: RelationRole | null;
};
type ConvertedAnchorUndo = {
  cardId: string;
  oldParentId: string;
  previousSourceId: string | null;
  previousAnchor: string;
  previousRelation: ConvertedRelationBefore;
};
type BatchMove = {
  ids: string[];
  parentId: ParentId;
  peerId?: string;
  includeFolders?: boolean;
  allowCardParent?: boolean;
  afterPeer?: boolean;
};
type BatchUndo = {
  previous: (Move & NameChange)[];
  expectedParentId: ParentId;
  order?: OrderChange[];
  converted?: ConvertedAnchorUndo[];
};
type ParentMove = { dragged: Move; target: Move };
type PositionedMove = Move & { position: number };
type ParentUndo = {
  dragged: PositionedMove;
  target: PositionedMove;
  order: OrderChange[];
  converted?: ConvertedAnchorUndo[];
};
type DirectoryChange = { affectedParents: ParentId[]; converted?: ConvertedAnchorUndo[] };
type BatchResult = DirectoryChange & { moved: (Move & NameChange)[]; order: OrderChange[] };

type DirectAnchor = Pick<AnchorSetRequest, 'from' | 'to' | 'section' | 'sourceRevision'>;
type AnchorState = { sourceId: string | null; anchor: string | null };
type DirectUndo = {
  move?: { action: 'restoreParentMove'; input: ParentUndo } | { action: 'restoreMovedCards'; input: BatchUndo };
  anchor?: { id: string; before: AnchorState; after: AnchorState };
};

export interface DirectoryMoveActions {
  placeDirectCards: {
    input: { ids: string[]; targetId: string; zone: RelationRole; anchor?: DirectAnchor };
    output: DirectoryChange & { undo: DirectUndo | null };
  };
  undoDirectCards: { input: DirectUndo; output: DirectoryChange };
  move: { input: Move; output: DirectoryChange & NameChange };
  restoreMove: {
    input: Move & NameChange & { expectedParentId: ParentId; converted?: ConvertedAnchorUndo[] };
    output: DirectoryChange;
  };
  moveCards: { input: BatchMove; output: BatchResult };
  restoreMovedCards: { input: BatchUndo; output: DirectoryChange };
  moveAsParent: { input: ParentMove; output: DirectoryChange & { undo: ParentUndo | null } };
  restoreParentMove: { input: ParentUndo; output: DirectoryChange };
}

export const DIRECTORY_MOVE_ACTIONS = [
  'placeDirectCards',
  'undoDirectCards',
  'move',
  'restoreMove',
  'moveCards',
  'restoreMovedCards',
  'moveAsParent',
  'restoreParentMove',
] as const satisfies readonly (keyof DirectoryMoveActions)[];
type DirectoryMoveAction = keyof DirectoryMoveActions;
export type DirectoryMoveRequest = <K extends DirectoryMoveAction>(
  action: K,
  payload: DirectoryMoveActions[K]['input'],
) => Promise<DirectoryMoveActions[K]['output']>;

function invalid(): never {
  throw Error(t('无效请求。'));
}
function stale(): never {
  throw Error(t('卡片位置已变化，无法撤销这次移动。'));
}
function id(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) invalid();
  return value;
}
function parentId(value: unknown): ParentId {
  return value === null ? null : id(value);
}
function flag(value: unknown): boolean | undefined {
  if (value !== undefined && typeof value !== 'boolean') invalid();
  return value;
}
function position(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) invalid();
  return value;
}
function moveInput(value: unknown): Move {
  const input = record(value);
  return { id: id(input.id), parentId: parentId(input.parentId) };
}
function positionedMove(value: unknown): PositionedMove {
  const input = record(value);
  return { ...moveInput(input), position: position(input.position) };
}
function moves(value: unknown): (Move & NameChange)[] {
  if (!Array.isArray(value)) invalid();
  const rows = value.map(row => ({ ...moveInput(row), ...readNameChange(record(row).nameUndo) }));
  if (new Set(rows.map(row => row.id)).size !== rows.length) invalid();
  return rows;
}
function ordering(value: unknown): OrderChange[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) invalid();
  const rows = value.map(item => {
    const row = record(item);
    return { id: id(row.id), before: position(row.before), after: position(row.after) };
  });
  if (new Set(rows.map(row => row.id)).size !== rows.length) invalid();
  return rows;
}
function change(...parents: ParentId[]): DirectoryChange {
  return { affectedParents: [...new Set(parents)] };
}

function anchorState(value: unknown): AnchorState {
  const state = record(value);
  if (state.anchor !== null && typeof state.anchor !== 'string') invalid();
  return { sourceId: parentId(state.sourceId), anchor: state.anchor };
}
const anchorSql = 'SELECT source_id AS sourceId,anchor FROM nodes WHERE id=? AND deleted_at IS NULL';
const previousSql = `SELECT source_id AS sourceId,anchor,related_role AS role FROM card_relations
    WHERE parent_id=? AND child_id=? AND kind='related'`;
const detachSql = 'UPDATE nodes SET source_id=NULL,anchor=NULL,updated_at=? WHERE id=?';
const restoreSql = 'UPDATE nodes SET source_id=?,anchor=?,updated_at=? WHERE id=?';
const upsertSql = `INSERT INTO card_relations(parent_id,child_id,kind,source_id,anchor,related_role)
        VALUES(?,?,'related',?,?,?) ON CONFLICT(parent_id,child_id,kind)
        DO UPDATE SET source_id=excluded.source_id,anchor=excluded.anchor,related_role=excluded.related_role`;
const removeSql = "DELETE FROM card_relations WHERE parent_id=? AND child_id=? AND kind='related'";
const positionSql = 'SELECT parent_id,position FROM nodes WHERE id=? AND deleted_at IS NULL';
const reorderSql = 'UPDATE nodes SET position=? WHERE id=?';

type Statement = ReturnType<Repository['query']>;
type Lookup<S extends string> = { query(sql: S): Pick<Statement, 'get'> };
type Mutation<S extends string> = { query(sql: S): Pick<Statement, 'run'> };
export type AnchorStateReader = Lookup<typeof anchorSql>;
type NodeReader = {
  getNode(
    id: string,
  ): Pick<NonNullable<ReturnType<Repository['getNode']>>, 'id' | 'kind' | 'parentId' | 'position'> | null;
};
type DetachAccess = NodeReader &
  AnchorStateReader &
  Lookup<typeof previousSql> &
  Mutation<typeof detachSql> &
  Parameters<typeof saveRelatedHighlight>[0];
type RestoreAccess = Mutation<typeof restoreSql | typeof upsertSql | typeof removeSql> &
  Parameters<typeof relatedSlot>[0] &
  Parameters<typeof recordRelatedRelation>[0];
type BatchWriter = DetachAccess &
  Pick<Repository, 'move' | 'path' | 'placeSiblings'> & {
    readonly directory: Pick<Repository['directory'], 'listActiveCardHoldState'>;
  };
type BatchRestorer = RestoreAccess &
  Pick<Repository, 'move'> &
  Lookup<typeof positionSql> &
  Mutation<typeof reorderSql>;
type MoveWriter = BatchWriter & BatchRestorer & Pick<Repository, 'transaction' | 'setAnchor'>;

function readAnchorState(repository: AnchorStateReader, cardId: string): AnchorState {
  const state = repository.query(anchorSql).get(cardId);
  if (!state) throw Error(t('卡片不存在。'));
  return { sourceId: state.sourceId as string | null, anchor: state.anchor as string | null };
}

function convertedAnchorsInput(value: unknown): ConvertedAnchorUndo[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) invalid();
  return value.map(item => {
    const row = record(item),
      rel = record(row.previousRelation);
    if (typeof row.previousAnchor !== 'string') invalid();
    if (rel.existed !== true && rel.existed !== false) invalid();
    if (rel.anchor !== null && typeof rel.anchor !== 'string') invalid();
    const role = rel.role;
    if (role !== null && role !== 'parent' && role !== 'child' && role !== 'sibling') invalid();
    return {
      cardId: id(row.cardId),
      oldParentId: id(row.oldParentId),
      previousSourceId: parentId(row.previousSourceId),
      previousAnchor: row.previousAnchor,
      previousRelation: { existed: rel.existed, sourceId: parentId(rel.sourceId), anchor: rel.anchor, role },
    };
  });
}

function convertDirectAnchorOnDetach(
  repository: DetachAccess,
  cardId: string,
  oldParentId: ParentId,
  newParentId: ParentId,
): ConvertedAnchorUndo | null {
  if (!oldParentId || oldParentId === newParentId) return null;
  const oldParent = repository.getNode(oldParentId);
  if (!oldParent || oldParent.kind === 'folder') return null;
  const state = readAnchorState(repository, cardId);
  if (!state.anchor || (state.sourceId !== null && state.sourceId !== oldParentId)) return null;
  let parsed: Anchor;
  try {
    parsed = JSON.parse(state.anchor) as Anchor;
  } catch {
    return null;
  }
  const { a, b } = relatedSlot(repository, oldParentId, cardId, 'child');
  const existing = repository.query(previousSql).get(a, b) as
    | { sourceId: string | null; anchor: string | null; role: RelationRole | null }
    | undefined;
  const previousRelation: ConvertedRelationBefore = existing
    ? {
        existed: true,
        sourceId: existing.sourceId ?? null,
        anchor: existing.anchor ?? null,
        role: existing.role ?? null,
      }
    : { existed: false, sourceId: null, anchor: null, role: null };
  saveRelatedHighlight(repository, oldParentId, cardId, { ...parsed, highlight: 'related' }, 'child');
  repository.query(detachSql).run(new Date().toISOString(), cardId);
  return { cardId, oldParentId, previousSourceId: state.sourceId, previousAnchor: state.anchor, previousRelation };
}

function restoreConvertedAnchors(repository: RestoreAccess, converted: ConvertedAnchorUndo[]): void {
  const now = new Date().toISOString();
  for (const item of converted) {
    repository.query(restoreSql).run(item.previousSourceId, item.previousAnchor, now, item.cardId);
    const { a, b } = relatedSlot(repository, item.oldParentId, item.cardId, 'child');
    if (item.previousRelation.existed) {
      repository
        .query(upsertSql)
        .run(a, b, item.previousRelation.sourceId, item.previousRelation.anchor, item.previousRelation.role);
      recordRelatedRelation(repository, a, b);
    } else {
      const removed = repository.query(removeSql).run(a, b).changes;
      if (removed)
        recordMemoryEvent(repository, {
          scope: 'relation',
          a,
          b,
          state: 'off',
          payload: { kind: 'related', ...(a > b ? { reverseSlot: true } : {}) },
        });
    }
  }
}

function moveBatch(repository: BatchWriter, input: BatchMove, check?: MoveCancelCheck): BatchResult {
  const { cardIds, holdIds } = repository.directory.listActiveCardHoldState(input.ids);
  assertHoldBatchAllowed(cardIds, holdIds, 'move');
  const { parentId, peerId } = input,
    selection = new Set(input.ids);
  const moved: BatchResult['moved'] = [...selection].flatMap(id => {
    const node = repository.getNode(id);
    if (!node || (node.kind === 'folder' && !input.includeFolders)) throw Error(t('选择中有不存在的卡片。'));
    if (repository.path(id).some(parent => parent.id !== id && selection.has(parent.id))) return [];
    if (node.parentId === parentId && !peerId) return [];
    return [{ id, parentId: node.parentId }];
  });
  const converted: ConvertedAnchorUndo[] = [];
  for (const node of moved) {
    check?.();
    const nameUndo = repository.move(node.id, parentId, undefined, peerId, input.allowCardParent);
    if (nameUndo) node.nameUndo = nameUndo;
    const item = convertDirectAnchorOnDetach(repository, node.id, node.parentId, parentId);
    if (item) converted.push(item);
  }
  const order =
    peerId && moved.length
      ? repository.placeSiblings(
          parentId,
          moved.map(node => node.id),
          peerId,
          !!input.afterPeer,
        )
      : [];
  check?.(true);
  return {
    moved,
    order,
    ...(converted.length ? { converted } : {}),
    ...(moved.length ? change(parentId, ...moved.map(node => node.parentId)) : change()),
  };
}

function restoreBatch(
  repository: BatchRestorer,
  previous: BatchUndo['previous'],
  expectedParentId: ParentId,
  order: OrderChange[],
  converted: ConvertedAnchorUndo[] = [],
): DirectoryChange {
  for (const { id, after } of order) {
    const row = repository.query(positionSql).get(id);
    if (!row || row.parent_id !== expectedParentId || row.position !== after) stale();
  }
  for (const row of previous) repository.move(row.id, row.parentId, restoreOptions(expectedParentId, row.nameUndo));
  for (const { id, before } of order) repository.query(reorderSql).run(before, id);
  if (converted.length) restoreConvertedAnchors(repository, converted);
  return previous.length || order.length ? change(expectedParentId, ...previous.map(node => node.parentId)) : change();
}

export function writeDirectoryMove(
  repository: MoveWriter,
  action: DirectoryMoveAction,
  payload: unknown,
  check?: MoveCancelCheck,
): DirectoryMoveActions[DirectoryMoveAction]['output'] {
  const input = record(payload);
  switch (action) {
    case 'placeDirectCards': {
      const { zone } = input,
        targetId = id(input.targetId);
      if (zone !== 'parent' && zone !== 'sibling' && zone !== 'child') invalid();
      if (!Array.isArray(input.ids) || !input.ids.length || input.ids.length > 10000) invalid();
      const ids = [...new Set(input.ids.map(id))];
      if (ids.includes(targetId) || (ids.length !== 1 && (zone === 'parent' || input.anchor !== undefined))) invalid();
      const anchor =
        input.anchor === undefined
          ? undefined
          : readAnchorSet({
              ...record(input.anchor),
              id: ids[0],
              sourceId: targetId,
              directoryScope: zone,
            });
      return repository.transaction(() => {
        const target = repository.getNode(targetId);
        if (!target || target.kind === 'folder') throw Error(t('卡片不存在。'));
        let affectedParents: ParentId[] = [];
        const undo: DirectUndo = {};
        const before = anchor ? readAnchorState(repository, ids[0]) : undefined;
        if (zone === 'parent') {
          const dragged = repository.getNode(ids[0]);
          if (!dragged || dragged.kind === 'folder') throw Error(t('卡片不存在。'));
          const result = writeDirectoryMove(repository, 'moveAsParent', {
            dragged,
            target,
          }) as DirectoryMoveActions['moveAsParent']['output'];
          affectedParents = result.affectedParents;
          if (result.undo) undo.move = { action: 'restoreParentMove', input: result.undo };
        } else {
          const parentId = zone === 'child' ? target.id : target.parentId;
          const result = moveBatch(repository, { ids, parentId, allowCardParent: true });
          affectedParents = result.affectedParents;
          if (result.moved.length)
            undo.move = {
              action: 'restoreMovedCards',
              input: {
                previous: result.moved,
                expectedParentId: parentId,
                order: result.order,
                ...(result.converted ? { converted: result.converted } : {}),
              },
            };
        }
        if (anchor && before) {
          repository.setAnchor(anchor);
          undo.anchor = { id: ids[0], before, after: readAnchorState(repository, ids[0]) };
          affectedParents = change(...affectedParents, target.parentId).affectedParents;
        }
        return { affectedParents, undo: undo.move || undo.anchor ? undo : null };
      });
    }
    case 'undoDirectCards': {
      const move = input.move === undefined ? undefined : record(input.move),
        anchor = input.anchor === undefined ? undefined : record(input.anchor);
      if (move && move.action !== 'restoreParentMove' && move.action !== 'restoreMovedCards') invalid();
      return repository.transaction(() => {
        if (anchor) {
          const cardId = id(anchor.id),
            before = anchorState(anchor.before),
            after = anchorState(anchor.after);
          const current = readAnchorState(repository, cardId);
          if (current.sourceId !== after.sourceId || current.anchor !== after.anchor) stale();
          repository.query(restoreSql).run(before.sourceId, before.anchor, new Date().toISOString(), cardId);
        }
        const moved = move
          ? writeDirectoryMove(repository, move.action as 'restoreParentMove' | 'restoreMovedCards', move.input)
          : change();
        return anchor ? change(...moved.affectedParents, repository.getNode(id(anchor.id))?.parentId ?? null) : moved;
      });
    }
    case 'move':
    case 'restoreMove': {
      const move = moveInput(input);
      const restore =
        action === 'restoreMove' ? restoreOptions(parentId(input.expectedParentId), input.nameUndo) : undefined;
      const convertedInput = action === 'restoreMove' ? convertedAnchorsInput(input.converted) : [];
      return repository.transaction(() => {
        const node = repository.getNode(move.id);
        if (!node) throw Error(t('目标位置不存在。'));
        if (restore && node.parentId !== restore.expectedParentId) stale();
        if (node.parentId === move.parentId) return change();
        const nameUndo = repository.move(move.id, move.parentId, restore);
        if (restore) {
          if (convertedInput.length) restoreConvertedAnchors(repository, convertedInput);
          return change(node.parentId, move.parentId);
        }
        const converted = convertDirectAnchorOnDetach(repository, move.id, node.parentId, move.parentId);
        const result = change(node.parentId, move.parentId);
        if (converted) result.converted = [converted];
        return nameUndo ? { ...result, nameUndo } : result;
      });
    }
    case 'moveCards': {
      if (!Array.isArray(input.ids)) invalid();
      const move = {
        ids: input.ids.map(id),
        parentId: parentId(input.parentId),
        peerId: input.peerId === undefined ? undefined : id(input.peerId),
        includeFolders: flag(input.includeFolders),
        allowCardParent: flag(input.allowCardParent),
        afterPeer: flag(input.afterPeer),
      };
      return repository.transaction(() => moveBatch(repository, move, check ?? moveCancelCheck(payload)));
    }
    case 'restoreMovedCards': {
      const previous = moves(input.previous),
        expected = parentId(input.expectedParentId),
        order = ordering(input.order),
        converted = convertedAnchorsInput(input.converted);
      return repository.transaction(() => restoreBatch(repository, previous, expected, order, converted));
    }
    case 'moveAsParent': {
      const dragged = moveInput(input.dragged),
        target = moveInput(input.target);
      if (dragged.id === target.id) invalid();
      return repository.transaction(() => {
        for (const row of [dragged, target]) {
          if (repository.getNode(row.id)?.parentId !== row.parentId) throw Error(t('卡片位置已变化，请重试。'));
        }
        if (target.parentId === dragged.id) return { undo: null, ...change() };
        const step = moveBatch(repository, {
          ids: [dragged.id],
          parentId: target.parentId,
          peerId: target.id,
          includeFolders: true,
          allowCardParent: true,
        });
        repository.move(target.id, dragged.id, undefined, undefined, true);
        const targetConverted = convertDirectAnchorOnDetach(repository, target.id, target.parentId, dragged.id);
        const converted = [...(step.converted ?? []), ...(targetConverted ? [targetConverted] : [])];
        const undo: ParentUndo = {
          dragged: { ...dragged, position: repository.getNode(dragged.id)!.position },
          target: { ...target, position: repository.getNode(target.id)!.position },
          order: step.order,
          ...(converted.length ? { converted } : {}),
        };
        return {
          undo,
          ...(converted.length ? { converted } : {}),
          ...change(dragged.parentId, target.parentId, dragged.id),
        };
      });
    }
    case 'restoreParentMove': {
      if (!Array.isArray(input.order)) invalid();
      const dragged = positionedMove(input.dragged),
        target = positionedMove(input.target),
        order = ordering(input.order),
        converted = convertedAnchorsInput(input.converted);
      if (dragged.id === target.id) invalid();
      return repository.transaction(() => {
        if (
          repository.getNode(dragged.id)?.position !== dragged.position ||
          repository.getNode(target.id)?.position !== target.position
        )
          stale();
        repository.move(target.id, target.parentId, { expectedParentId: dragged.id });
        restoreBatch(repository, [dragged], target.parentId, order);
        if (converted.length) restoreConvertedAnchors(repository, converted);
        return change(dragged.parentId, target.parentId, dragged.id);
      });
    }
  }
}
