/** 节点读写、正文保存及高亮锚点转换/粘贴请求契约校验。 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { AttachmentDocument } from '../../core/attachment-document';
import type {
  AnchorRangeUpdate,
  CardSavedBroadcast,
  ConvertHighlightInput,
  CreateInput,
  DirectedHighlightInput,
  HighlightPasteInput,
  HighlightPasteResult,
  HighlightPasteUndo,
  KindChangeUndoSnapshot,
  Material,
  SaveInput,
} from '../../core/model';
import {
  type AnchorSection,
  attachmentDoc,
  type CardKind,
  cardKind,
  type DirectoryScope,
  id,
  invalid,
  listOf,
  nonNegInt,
  optCardDocuments,
  optId,
  optNonNegInt,
  optSection,
  optText,
  record,
  section,
  validStudyId,
} from './primitives';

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

export function readKindChangeUndo(input: unknown): KindChangeUndoSnapshot {
  const value = record(input);
  const { id: nodeId, previousKind, afterKind, afterRevision } = value;
  if (
    typeof nodeId !== 'string' ||
    !nodeId ||
    (previousKind !== 'topic' && previousKind !== 'material' && previousKind !== 'cloze') ||
    (afterKind !== 'topic' && afterKind !== 'material' && afterKind !== 'cloze') ||
    !Number.isInteger(afterRevision)
  )
    invalid();
  return input as KindChangeUndoSnapshot;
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
  return undo as HighlightPasteUndo;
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
  const systemFolderId = optText(value.systemFolderId);
  if (systemFolderId !== undefined && (kind !== 'material' || !validStudyId(systemFolderId))) invalid();
  const reviewDeckId = optText(value.reviewDeckId);
  if (reviewDeckId !== undefined && (kind !== 'cloze' || !validStudyId(reviewDeckId))) invalid();
  const wrapId = optText(value.wrapId);
  if (wrapId !== undefined && !wrapId.trim()) invalid();
  let readingSession: { sessionId: string; token: string } | undefined;
  if (value.readingSession !== undefined) {
    const rs = record(value.readingSession);
    if (!validStudyId(rs.sessionId) || typeof rs.token !== 'string' || !rs.token.trim()) invalid();
    readingSession = { sessionId: rs.sessionId, token: rs.token };
  }
  return {
    parentId,
    kind,
    ...(systemFolderId === undefined ? {} : { systemFolderId }),
    ...(reviewDeckId === undefined ? {} : { reviewDeckId }),
    ...(title === undefined ? {} : { title }),
    ...(content === undefined ? {} : { content }),
    ...(answer === undefined ? {} : { answer }),
    ...(from === undefined ? {} : { from: nonNegInt(from), to: nonNegInt(to) }),
    ...(sec === undefined ? {} : { section: sec }),
    ...(value.revision === undefined ? {} : { revision: nonNegInt(value.revision) }),
    ...(sourceId === undefined ? {} : { sourceId }),
    ...(prerequisite === undefined ? {} : { prerequisite }),
    ...(wrapId === undefined ? {} : { wrapId }),
    ...(readingSession === undefined ? {} : { readingSession }),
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
