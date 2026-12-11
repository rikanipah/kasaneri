/** 数据与 Worker 契约共用的基础标量、标识符与结构体校验原子零件。 */
import { validAttachmentDocument, type AttachmentDocument, type CardDocuments } from '../../core/attachment-document';
import { t } from '../../core/i18n';
import type { NodeKind } from '../../core/model';

export function invalidStudyRequest(): never {
  throw Error(t('无效请求。'));
}

export function invalid(): never {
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

export function record(value: unknown): Record<string, unknown> {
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

export const id = relationId;
export const zoneId = relationId;

export function optId(value: unknown): string | undefined {
  return value === undefined ? undefined : id(value);
}

export function optText(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') invalid();
  return value;
}

export function flag(value: unknown): boolean | undefined {
  if (value !== undefined && typeof value !== 'boolean') invalid();
  return value;
}

export function validStudyRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function nonNegInt(value: unknown): number {
  if (!validStudyRevision(value)) invalid();
  return value;
}

export function optNonNegInt(value: unknown): number | undefined {
  return value === undefined ? undefined : nonNegInt(value);
}

export type AnchorSection = 'question' | 'answer';
export type DirectoryScope = 'parent' | 'child' | 'sibling';
export type CardKind = Exclude<NodeKind, 'folder'>;

export function section(value: unknown): AnchorSection {
  if (value !== 'question' && value !== 'answer') invalid();
  return value;
}

export function optSection(value: unknown): AnchorSection | undefined {
  return value === undefined ? undefined : section(value);
}

export function cardKind(value: unknown): CardKind {
  if (value !== 'topic' && value !== 'material' && value !== 'cloze') invalid();
  return value;
}

export function attachmentDoc(value: unknown): AttachmentDocument {
  if (!validAttachmentDocument(value as AttachmentDocument)) invalid();
  return value as AttachmentDocument;
}

export function optCardDocuments(value: unknown): CardDocuments | undefined {
  if (value === undefined) return undefined;
  const input = record(value);
  if (
    !validAttachmentDocument(input.content as CardDocuments['content']) ||
    !validAttachmentDocument(input.answer as CardDocuments['answer'])
  )
    invalid();
  return input as unknown as CardDocuments;
}

export function listOf<T>(value: unknown, parse: (item: unknown) => T): T[] {
  if (!Array.isArray(value)) invalid();
  return value.map(parse);
}
