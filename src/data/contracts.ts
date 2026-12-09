/** Data/Worker 层统一请求校验与类型契约（合并原 12 份碎片化 *-contracts / worker-validate）。 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { validAttachmentDocument, type AttachmentDocument, type CardDocuments } from '../core/attachment-document';
import { t } from '../core/i18n';
import {
  assetEmbeds,
  parseAssetEmbed,
  validImageBox,
  type ImageOcclusionInput,
  type ImageOcclusionUndo,
} from '../core/image-occlusion';
import type {
  AnchorRangeUpdate,
  CardRelationKey,
  CardSavedBroadcast,
  ChildrenPage,
  ConvertHighlightInput,
  CreateInput,
  DirectedHighlightInput,
  HighlightPasteInput,
  HighlightPasteResult,
  HighlightPasteUndo,
  Material,
  NodeKind,
  RelationRole,
  SaveInput,
  ZoneKind,
} from '../core/model';
import type { StudyActions } from '../study/contracts';
import { validRelatedAnchor } from '../sync/memory-ops';
import { validateSchedule } from '../sync/study-changes';
import type { CardRelations, MemoryEdge, RestorableRelation } from './card-relations';
import type { Repository } from './database';

// ==================== Shared Validation Primitives ====================

export function invalidStudyRequest(): never {
  throw Error(t('无效请求。'));
}
function invalid(): never {
  throw Error(t('无效请求。'));
}

export function studyRecord(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function record(value: unknown): Record<string, unknown> {
  if (!studyRecord(value)) invalid();
  return value;
}

export function validStudyId(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim();
}

export function relationId(value: unknown): string {
  if (!validStudyId(value)) invalid();
  return value;
}
const id = relationId;
export const zoneId = relationId;

function optId(value: unknown): string | undefined {
  return value === undefined ? undefined : id(value);
}

function optText(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') invalid();
  return value;
}

function flag(value: unknown): boolean | undefined {
  if (value !== undefined && typeof value !== 'boolean') invalid();
  return value;
}

export function validStudyRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function nonNegInt(value: unknown): number {
  if (!validStudyRevision(value)) invalid();
  return value;
}

function optNonNegInt(value: unknown): number | undefined {
  return value === undefined ? undefined : nonNegInt(value);
}

export type AnchorSection = 'question' | 'answer';
export type DirectoryScope = 'parent' | 'child' | 'sibling';
export type CardKind = Exclude<NodeKind, 'folder'>;

function section(value: unknown): AnchorSection {
  if (value !== 'question' && value !== 'answer') invalid();
  return value;
}

function optSection(value: unknown): AnchorSection | undefined {
  return value === undefined ? undefined : section(value);
}

function cardKind(value: unknown): CardKind {
  if (value !== 'topic' && value !== 'material' && value !== 'cloze') invalid();
  return value;
}

function attachmentDoc(value: unknown): AttachmentDocument {
  if (!validAttachmentDocument(value as AttachmentDocument)) invalid();
  return value as AttachmentDocument;
}

function optCardDocuments(value: unknown): CardDocuments | undefined {
  if (value === undefined) return undefined;
  const input = record(value);
  if (
    !validAttachmentDocument(input.content as CardDocuments['content']) ||
    !validAttachmentDocument(input.answer as CardDocuments['answer'])
  )
    invalid();
  return input as unknown as CardDocuments;
}

function listOf<T>(value: unknown, parse: (item: unknown) => T): T[] {
  if (!Array.isArray(value)) invalid();
  return value.map(parse);
}

// ==================== Worker / Zone / Study Helpers ====================

export function validPrerequisiteMode(value: unknown): value is StudyActions['setPrerequisite']['input']['mode'] {
  return value === null || value === 'require' || value === 'ignore';
}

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

export function validSessionMode(value: unknown): value is 'cards' | 'reading' {
  return value === 'cards' || value === 'reading';
}

export function validateStudySubmission(value: unknown): asserts value is StudyActions['pauseCard']['input'] {
  const input = value as Partial<StudyActions['pauseCard']['input']> | null;
  if (!validStudyId(input?.sessionId) || !validStudyId(input?.token) || !validStudyRevision(input?.revision)) invalid();
}

export function validateStudyChange(value: unknown): StudyActions['undoBuryCard']['input']['change'] {
  const change = value as Partial<StudyActions['undoBuryCard']['input']['change']> | null;
  if (!validStudyId(change?.id)) invalid();
  return { id: change.id, before: validateSchedule(change.before), after: validateSchedule(change.after) };
}

// ==================== Anchor Contracts ====================

export interface AnchorSetRequest {
  id: string;
  from: number;
  to: number;
  sourceId?: string;
  sourceRevision?: number;
  section?: AnchorSection;
  directoryScope?: DirectoryScope;
}
export interface HighlightRemovalRequest {
  id: string;
  sourceId?: string;
  prerequisite?: true;
}
export interface AnchorActions {
  setAnchor: { input: AnchorSetRequest; output: { quote: string; start: number } };
  setDirectedHighlight: { input: DirectedHighlightInput; output: { quote: string; start: number } };
  removeHighlight: { input: HighlightRemovalRequest; output: boolean };
}

export function readAnchorSet(input: unknown): AnchorSetRequest {
  const value = record(input),
    from = nonNegInt(value.from),
    to = nonNegInt(value.to);
  if (to <= from) invalid();
  const directoryScope =
    value.directoryScope === undefined
      ? undefined
      : value.directoryScope === 'parent' || value.directoryScope === 'child' || value.directoryScope === 'sibling'
        ? value.directoryScope
        : invalid();
  if (directoryScope !== undefined && (value.sourceId === undefined || value.sourceRevision === undefined)) invalid();
  return {
    id: id(value.id),
    from,
    to,
    sourceId: optId(value.sourceId),
    sourceRevision: optNonNegInt(value.sourceRevision),
    section: optSection(value.section),
    directoryScope,
  };
}

export function readDirectedHighlight(input: unknown): DirectedHighlightInput {
  const value = record(input),
    from = nonNegInt(value.from),
    to = nonNegInt(value.to);
  const { relation, prerequisite } = value;
  if (
    prerequisite !== undefined &&
    (relation !== undefined || (prerequisite !== true && prerequisite !== 'parent' && prerequisite !== 'child'))
  )
    invalid();
  if (to <= from || (relation !== undefined && relation !== 'parent' && relation !== 'sibling' && relation !== 'child'))
    invalid();
  return {
    sourceId: id(value.sourceId),
    targetId: id(value.targetId),
    from,
    to,
    section: section(value.section),
    revision: nonNegInt(value.revision),
    ...(relation === undefined ? {} : { relation }),
    ...(prerequisite === undefined ? {} : { prerequisite }),
  };
}

export function readHighlightRemoval(input: unknown): HighlightRemovalRequest {
  const value = record(input);
  if (value.prerequisite !== undefined && (value.prerequisite !== true || value.sourceId === undefined)) invalid();
  return {
    id: id(value.id),
    sourceId: optId(value.sourceId),
    ...(value.prerequisite === true ? { prerequisite: true } : {}),
  };
}

// ==================== Content Write & Highlight Move Contracts ====================

function anchorRanges(value: unknown): AnchorRangeUpdate['ranges'] {
  return listOf(value, item => {
    const r = record(item),
      start = nonNegInt(r.start),
      end = nonNegInt(r.end);
    if (end <= start) invalid();
    return { start, end };
  });
}

function anchorUpdate(value: unknown): AnchorRangeUpdate {
  const input = record(value),
    directed = input.directed;
  const update: AnchorRangeUpdate = {
    id: id(input.id),
    section: optSection(input.section),
    ...(directed === undefined
      ? {}
      : typeof directed !== 'boolean' && directed !== 'prerequisite'
        ? invalid()
        : { directed }),
    ranges: anchorRanges(input.ranges),
  };
  if (input.expected !== undefined) update.expected = anchorRanges(input.expected);
  return update;
}

export function readSaveInput(input: unknown): SaveInput {
  const value = record(input),
    anchors = value.anchors;
  if (anchors !== undefined && !Array.isArray(anchors)) invalid();
  return {
    id: id(value.id),
    revision: nonNegInt(value.revision),
    content: typeof value.content === 'string' ? value.content : invalid(),
    answer: typeof value.answer === 'string' ? value.answer : invalid(),
    documents: optCardDocuments(value.documents),
    ...(anchors === undefined ? {} : { anchors: (anchors as unknown[]).map(anchorUpdate) }),
  };
}

export function readKindChange(input: unknown): { id: string; kind: CardKind } {
  const value = record(input);
  return { id: id(value.id), kind: cardKind(value.kind) };
}

export function readHighlightConversion(input: unknown): ConvertHighlightInput {
  const value = record(input),
    { relation, directed } = value;
  if (relation !== 'parent' && relation !== 'sibling' && relation !== 'child') invalid();
  if (typeof directed !== 'boolean') invalid();
  return {
    sourceId: id(value.sourceId),
    targetId: id(value.targetId),
    relation,
    section: section(value.section),
    revision: nonNegInt(value.revision),
    directed,
  };
}

type SignedUndo = HighlightPasteUndo & { proof: string };
type RestoredHighlight = { revision: number; document: AttachmentDocument };
type PastedHighlight = Omit<HighlightPasteResult, 'undo'> & { undo: SignedUndo };
export interface HighlightMovePublication {
  response: PastedHighlight | RestoredHighlight;
  saved: CardSavedBroadcast;
  parents: Array<string | null>;
}

const hmacKey = randomBytes(32);
const signUndo = (value: unknown): Buffer => createHmac('sha256', hmacKey).update(JSON.stringify(value)).digest();

export function readHighlightMove(input: unknown): HighlightPasteInput {
  const value = record(input),
    from = nonNegInt(value.from),
    to = nonNegInt(value.to);
  if (to < from) invalid();
  return {
    childId: id(value.childId),
    sourceId: id(value.sourceId),
    sourceSection: section(value.sourceSection),
    targetId: id(value.targetId),
    targetRevision: nonNegInt(value.targetRevision),
    section: section(value.section),
    from,
    to,
    document: attachmentDoc(value.document),
    expectedDocument: attachmentDoc(value.expectedDocument),
  };
}

export function signedHighlightMove(undo: HighlightPasteUndo): SignedUndo {
  return { ...undo, proof: signUndo(undo).toString('hex') };
}

export function readHighlightMoveUndo(input: unknown): HighlightPasteUndo {
  const { proof, ...undo } = record(input);
  if (
    typeof proof !== 'string' ||
    !/^[0-9a-f]{64}$/.test(proof) ||
    !timingSafeEqual(Buffer.from(proof, 'hex'), signUndo(undo))
  )
    invalid();
  return undo as unknown as HighlightPasteUndo;
}

export function highlightMovePublication(
  response: HighlightMovePublication['response'],
  card: Material,
  undo: HighlightPasteUndo,
): HighlightMovePublication {
  const { id: cardId, revision, content, answer, documents } = card;
  return {
    response,
    saved: { id: cardId, revision, content, answer, documents },
    parents: [...new Set([undo.previousParentId, undo.targetId])],
  };
}

// ==================== Node Write Contracts ====================

export interface CreateMemoryChildRequest {
  id: string;
  title: string;
  kind?: CardKind;
}
export interface RenameRequest {
  id: string;
  title: string;
}

export function readCreateRequest(input: unknown): CreateInput {
  const value = record(input),
    kind = value.kind;
  if (kind !== 'folder' && kind !== 'topic' && kind !== 'material' && kind !== 'cloze') invalid();
  const rawParentId = value.parentId;
  let parentId: string | null = null;
  if (rawParentId === undefined) {
    if (kind !== 'folder') invalid();
  } else if (rawParentId === null) {
    parentId = null;
  } else if (validStudyId(rawParentId)) {
    parentId = rawParentId;
  } else invalid();
  const title = optText(value.title);
  if (title !== undefined && !title.trim()) invalid();
  const content = optText(value.content),
    answer = optText(value.answer);
  const { prerequisite, from, to } = value;
  if (prerequisite !== undefined && prerequisite !== 'parent' && prerequisite !== 'child') invalid();
  const sec = optSection(value.section);
  if ((from === undefined) !== (to === undefined)) invalid();
  if (from !== undefined) {
    if (nonNegInt(from) > nonNegInt(to)) invalid();
    if (from !== to && value.revision === undefined) invalid();
  }
  const sourceId = optText(value.sourceId);
  if ((sourceId !== undefined || value.revision !== undefined) && (from === undefined || to === undefined)) invalid();
  if (
    prerequisite !== undefined &&
    (kind !== 'cloze' ||
      sourceId === undefined ||
      from === undefined ||
      to === undefined ||
      from === to ||
      value.revision === undefined)
  )
    invalid();
  const wrapId = optText(value.wrapId);
  if (wrapId !== undefined && !wrapId.trim()) invalid();
  return {
    parentId,
    kind,
    ...(title === undefined ? {} : { title }),
    ...(content === undefined ? {} : { content }),
    ...(answer === undefined ? {} : { answer }),
    ...(from === undefined ? {} : { from: nonNegInt(from), to: nonNegInt(to) }),
    ...(sec === undefined ? {} : { section: sec }),
    ...(value.revision === undefined ? {} : { revision: nonNegInt(value.revision) }),
    ...(sourceId === undefined ? {} : { sourceId }),
    ...(prerequisite === undefined ? {} : { prerequisite }),
    ...(wrapId === undefined ? {} : { wrapId }),
    documents: optCardDocuments(value.documents),
  };
}

export function readCreateMemoryChild(input: unknown): CreateMemoryChildRequest {
  const value = record(input);
  return {
    id: id(value.id),
    title: id(value.title),
    kind: value.kind === undefined ? undefined : cardKind(value.kind),
  };
}

export function readRenameRequest(input: unknown): RenameRequest {
  const value = record(input);
  return { id: id(value.id), title: id(value.title) };
}

// ==================== Image Occlusion Contracts ====================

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

export function validateOcclusionUndo(repository: Repository, snapshot: ImageOcclusionSnapshot): Array<string | null> {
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
  repository: Repository,
  changes: ImageOcclusionUndo['changes'],
): CardSavedBroadcast[] {
  return [...new Set(changes.map(c => c.id))].flatMap(cardId => {
    const node = repository.getNode(cardId);
    return node
      ? [{ id: cardId, revision: node.revision, content: node.content, answer: node.answer, documents: node.documents }]
      : [];
  });
}

// ==================== Relation Contracts ====================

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

export * from './contracts-extra';
