/** 关联树、图片遮挡及三区容器动作的请求契约校验。 */
import { t } from '../../core/i18n';
import {
  assetEmbeds,
  parseAssetEmbed,
  validImageBox,
  type ImageOcclusionInput,
  type ImageOcclusionUndo,
} from '../../core/image-occlusion';
import type { CardRelationKey, CardSavedBroadcast, ChildrenPage, RelationRole, ZoneKind } from '../../core/model';
import { validRelatedAnchor } from '../../sync/op-reducers';
import type { CardRelations, MemoryEdge, RestorableRelation } from '../relations';
import type { Material } from '../../core/model';
import { flag, id, invalid, listOf, nonNegInt, record, section, studyRecord } from './primitives';

export function zoneKind(value: unknown): ZoneKind {
  if (value === 'review' || value === 'system') return value;
  invalid();
}

export function zonePage(cursor: unknown, limit: unknown): { cursor: ChildrenPage['cursor']; limit?: number } {
  if (limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1)) invalid();
  if (cursor == null) return { cursor: null, limit };
  if (!studyRecord(cursor) || typeof cursor.position !== 'number' || !Number.isSafeInteger(cursor.position)) invalid();
  return { cursor: { position: cursor.position, id: id(cursor.id) }, limit };
}

export function zonePlacement(peerId: unknown, after: unknown): [string | undefined, boolean] {
  if (after !== undefined && typeof after !== 'boolean') invalid();
  return [peerId == null ? undefined : id(peerId), after ?? false];
}

export type ImageOcclusionSnapshot = ImageOcclusionUndo & { sourceId: string; assetId: string };

export interface ImageOcclusionPublication {
  undo?: ImageOcclusionSnapshot;
  saved: CardSavedBroadcast[];
  parents: Array<string | null>;
}

export interface ImageOcclusionRequest {
  (action: 'saveImageOcclusion', payload: ImageOcclusionInput): Promise<ImageOcclusionSnapshot>;
  (action: 'undoImageOcclusion', payload: ImageOcclusionSnapshot): Promise<void>;
}

export function readOcclusionInput(input: unknown): ImageOcclusionInput {
  const value = record(input),
    { token, boxes } = value;
  if (typeof token !== 'string' || !Array.isArray(boxes) || !boxes.every(validImageBox)) invalid();
  return {
    id: id(value.id),
    section: section(value.section),
    from: nonNegInt(value.from),
    token,
    revision: nonNegInt(value.revision),
    boxes,
  };
}

export function readOcclusionUndo(input: unknown): ImageOcclusionSnapshot {
  const value = record(input),
    { assetId } = value;
  if (
    typeof assetId !== 'string' ||
    !/^[a-f0-9]{64}$/.test(assetId) ||
    !Array.isArray(value.created) ||
    !Array.isArray(value.changes)
  )
    invalid();
  const sourceId = id(value.sourceId),
    created = value.created.map(id);
  if (new Set(created).size !== created.length || created.includes(sourceId)) invalid();
  const changes = value.changes.map(item => {
    const change = record(item),
      idValue = id(change.id),
      { before, after } = change;
    if (typeof before !== 'string' || typeof after !== 'string' || before === after || created.includes(idValue))
      invalid();
    const area = section(change.section);
    if (idValue !== sourceId && area !== 'question') invalid();
    return { id: idValue, section: area, before, after };
  });
  if (new Set(changes.map(c => JSON.stringify([c.id, c.section]))).size !== changes.length) invalid();
  return { sourceId, assetId, created, changes };
}

function changesOnlyImage(before: string, after: string, assetId: string, inSource: boolean): boolean {
  for (const match of before.matchAll(assetEmbeds)) {
    const previous = parseAssetEmbed(match[0]),
      at = match.index!;
    if (previous?.assetId !== assetId) continue;
    const prefix = before.slice(0, at),
      suffix = before.slice(at + match[0].length);
    if (!after.startsWith(prefix) || !after.endsWith(suffix)) continue;
    const replacement = parseAssetEmbed(after.slice(at, after.length - suffix.length));
    if (
      !replacement ||
      replacement.assetId !== assetId ||
      previous.display !== replacement.display ||
      previous.name !== replacement.name
    )
      continue;
    if (inSource && !previous.mask && !replacement.mask) return true;
    if (!inSource && previous.mask && previous.mask.id === replacement.mask?.id) return true;
  }
  return false;
}

type NodeReader<K extends keyof Material> = { getNode(id: string): Pick<Material, K> | null };

export function validateOcclusionUndo(
  repository: NodeReader<'id' | 'kind' | 'sourceId' | 'content' | 'parentId'>,
  snapshot: ImageOcclusionSnapshot,
): Array<string | null> {
  const source = repository.getNode(snapshot.sourceId);
  if (!source || source.kind === 'folder') throw Error(t('图片或卡片已变化，无法撤销遮挡。'));
  for (const change of snapshot.changes) {
    const inSource = change.id === source.id;
    if (!changesOnlyImage(change.before, change.after, snapshot.assetId, inSource)) invalid();
    if (!inSource) {
      const child = repository.getNode(change.id);
      if (child?.kind !== 'cloze' || child.sourceId !== source.id) throw Error(t('图片或卡片已变化，无法撤销遮挡。'));
    }
  }
  const parents = new Set<string | null>();
  for (const childId of snapshot.created) {
    const child = repository.getNode(childId);
    if (
      child?.kind !== 'cloze' ||
      child.sourceId !== source.id ||
      ![...child.content.matchAll(assetEmbeds)].some(m => m[1] === snapshot.assetId && parseAssetEmbed(m[0])?.mask)
    )
      throw Error(t('图片或卡片已变化，无法撤销遮挡。'));
    parents.add(child.parentId);
  }
  return [...parents];
}

export function savedOcclusionCards(
  repository: NodeReader<'revision' | 'content' | 'answer' | 'documents'>,
  changes: ImageOcclusionUndo['changes'],
): CardSavedBroadcast[] {
  return [...new Set(changes.map(c => c.id))].flatMap(cardId => {
    const node = repository.getNode(cardId);
    return node
      ? [{ id: cardId, revision: node.revision, content: node.content, answer: node.answer, documents: node.documents }]
      : [];
  });
}

type MemoryChange = { before: MemoryEdge[]; after: MemoryEdge[] };
export type RemovedPrerequisite = { id: string; prerequisiteId: string };
type RelationRemoval = ReturnType<CardRelations['removeCurrent']> & { prerequisites?: RemovedPrerequisite[] };
type MemoryDrop = { ids: string[]; targetId: string; add?: boolean } & (
  | { zone: 'parent' | 'child' }
  | { zone: 'sibling'; parentId?: string }
);

export interface RelatedCardRequest {
  id: string;
  targetId: string;
  relation?: RelationRole;
}

export interface MemoryChildRequest {
  id: string;
  targetId: string;
  requirePrerequisite?: boolean;
  requireParentPrerequisite?: boolean;
}

export interface RelationActions {
  addRelatedCard: { input: RelatedCardRequest; output: boolean };
  addMemoryChild: { input: MemoryChildRequest; output: boolean };
  addMemoryPrerequisites: { input: { id: string; targetIds: string[]; role: 'parent' | 'child' }; output: boolean };
  addHighlightMemoryRelation: { input: Parameters<CardRelations['addHighlightMemoryRelation']>[0]; output: boolean };
  moveMemoryChild: { input: { id: string; parentId: string }; output: ReturnType<CardRelations['moveMemoryChild']> };
  dropMemoryChild: {
    input: { draggedId: string; targetId: string };
    output: ReturnType<CardRelations['dropMemoryChild']>;
  };
  dropMemoryParent: {
    input: { draggedId: string; targetId: string };
    output: ReturnType<CardRelations['dropMemoryParent']>;
  };
  relateMemoryCards: { input: MemoryDrop; output: MemoryChange[] };
  restoreMemoryEdges: { input: MemoryChange | { changes: MemoryChange[] }; output: boolean };
  removeCurrentCardRelations: { input: { id: string } | { ids: string[] }; output: RelationRemoval };
  restoreCardRelations: { input: RelationRemoval; output: boolean };
  removeAllCardRelations: { input: { id: string }; output: number };
  removeCardRelation: { input: { id: string; relation: CardRelationKey }; output: boolean };
}

export type RelationRequest = <K extends keyof RelationActions>(
  action: K,
  payload: RelationActions[K]['input'],
) => Promise<RelationActions[K]['output']>;

function edgeEndpoints(value: unknown): { parentId: string; childId: string } {
  const input = record(value),
    parentId = id(input.parentId),
    childId = id(input.childId);
  if (parentId === childId) invalid();
  return { parentId, childId };
}

export function relationKey(value: unknown): CardRelationKey {
  const input = record(value),
    kind = input.kind;
  if (kind !== 'memory' && kind !== 'related' && kind !== 'sibling') invalid();
  return { ...edgeEndpoints(input), kind };
}

function restoredEdge(value: unknown): RestorableRelation {
  const input = record(value),
    key = relationKey(input),
    relatedRole = input.relatedRole;
  if (
    relatedRole !== undefined &&
    (key.kind !== 'related' || (relatedRole !== 'parent' && relatedRole !== 'child' && relatedRole !== 'sibling'))
  )
    invalid();
  const restored: RestorableRelation = {
    ...key,
    ...(relatedRole === undefined ? {} : { relatedRole: relatedRole as RelationRole }),
  };
  if (input.sourceId === undefined && input.anchor === undefined) return restored;
  const sourceId = id(input.sourceId),
    anchor = input.anchor;
  if (
    key.kind !== 'related' ||
    (sourceId !== key.parentId && sourceId !== key.childId) ||
    (anchor !== null && !validRelatedAnchor(anchor))
  )
    invalid();
  return { ...restored, sourceId, anchor };
}

function memoryChange(value: unknown): MemoryChange {
  const input = record(value);
  const parse = (item: unknown): MemoryEdge => {
    const candidate = record(item),
      ids = edgeEndpoints(candidate);
    if (candidate.kind !== undefined && candidate.kind !== 'sibling') invalid();
    if (candidate.kind !== 'sibling') return ids;
    const [parentId, childId] = [ids.parentId, ids.childId].sort();
    return { parentId, childId, kind: 'sibling' };
  };
  return { before: listOf(input.before, parse), after: listOf(input.after, parse) };
}

export function readMemoryUndo(input: unknown): MemoryChange[] {
  const value = record(input);
  return 'changes' in value ? listOf(value.changes, memoryChange) : [memoryChange(value)];
}

export function readRelationUndo(input: unknown): RelationActions['restoreCardRelations']['input'] {
  const value = record(input);
  const prerequisites =
    value.prerequisites === undefined
      ? undefined
      : listOf(value.prerequisites, item => {
          const row = record(item),
            cardId = id(row.id),
            prerequisiteId = id(row.prerequisiteId);
          if (cardId === prerequisiteId) invalid();
          return { id: cardId, prerequisiteId };
        });
  return { removed: listOf(value.removed, restoredEdge), promoted: listOf(value.promoted, relationKey), prerequisites };
}

export function readRelationSelection(input: unknown): string[] {
  const value = record(input);
  const ids = 'ids' in value ? listOf(value.ids, id) : [id(value.id)];
  if (!ids.length || ids.length > 10000) invalid();
  return [...new Set(ids)];
}

export function readMemoryDrop(input: unknown): MemoryDrop {
  const value = record(input),
    zone = value.zone,
    ids = [...new Set(listOf(value.ids, id))],
    targetId = id(value.targetId);
  const add = value.add === undefined ? {} : { add: flag(value.add) };
  if (zone === 'sibling')
    return { ids, targetId, zone, ...add, ...(value.parentId === undefined ? {} : { parentId: id(value.parentId) }) };
  if (zone !== 'parent' && zone !== 'child') invalid();
  return { ids, targetId, zone, ...add };
}

export function readHighlightMemoryRelation(input: unknown): RelationActions['addHighlightMemoryRelation']['input'] {
  const value = record(input),
    { kind, role } = value,
    sec = section(value.section);
  if (kind !== 'related' && kind !== 'prerequisite' && kind !== 'memory') invalid();
  if ((role !== 'parent' && role !== 'sibling' && role !== 'child') || (kind === 'prerequisite' && role === 'sibling'))
    invalid();
  return {
    sourceId: id(value.sourceId),
    focusId: id(value.focusId),
    targetId: id(value.targetId),
    section: sec,
    kind,
    role,
  };
}

export function readMemoryPrerequisites(input: unknown): RelationActions['addMemoryPrerequisites']['input'] {
  const value = record(input),
    cardId = id(value.id),
    role = value.role;
  if (role !== 'parent' && role !== 'child') invalid();
  const targetIds = [...new Set(listOf(value.targetIds, id))];
  if (!targetIds.length || targetIds.includes(cardId)) invalid();
  return { id: cardId, targetIds, role };
}

export function readRelatedCard(input: unknown): RelatedCardRequest {
  const value = record(input),
    relation = value.relation;
  if (relation !== undefined && relation !== 'parent' && relation !== 'child' && relation !== 'sibling') invalid();
  return { id: id(value.id), targetId: id(value.targetId), ...(relation === undefined ? {} : { relation }) };
}

export function readMemoryChild(input: unknown): MemoryChildRequest {
  const value = record(input),
    requirePrerequisite = flag(value.requirePrerequisite),
    requireParentPrerequisite = flag(value.requireParentPrerequisite);
  if (requirePrerequisite && requireParentPrerequisite) invalid();
  return {
    id: id(value.id),
    targetId: id(value.targetId),
    ...(requirePrerequisite === undefined ? {} : { requirePrerequisite }),
    ...(requireParentPrerequisite === undefined ? {} : { requireParentPrerequisite }),
  };
}
