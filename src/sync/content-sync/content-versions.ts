/** 计算内容版本标识，检查父链、合并与冲突候选。 */
import { t } from '../../core/i18n';
import { createHash } from 'node:crypto';
import type { Anchor, NodeKind } from '../../core/model';

export type CardContent = {
  kind: NodeKind;
  parentId: string | null;
  sourceId: string | null;
  title: string;
  content: string;
  answer: string;
  anchor: Anchor | null;
  position: number;
  priority: number | null;
};

export type ContentVersion = {
  id: string;
  nodeId: string;
  parents: string[];
  value: CardContent | null;

  createdAt?: number;
};

export const CONTENT_BATCH_SIZE = 200;
export const isVersionId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);

export function validateContentVersion(version: ContentVersion): void {
  if (
    !isVersionId(version?.id) ||
    typeof version.nodeId !== 'string' ||
    !version.nodeId ||
    !Array.isArray(version.parents) ||
    !version.parents.every(isVersionId) ||
    (version.createdAt !== undefined && (!Number.isSafeInteger(version.createdAt) || version.createdAt < 0))
  ) {
    throw Error(t('收到无效的卡片版本。'));
  }
  const value = version.value;
  if (value === null) return;
  if (
    !value ||
    !['folder', 'topic', 'material', 'cloze'].includes(value.kind) ||
    ![value.title, value.content, value.answer].every(text => typeof text === 'string') ||
    !Number.isSafeInteger(value.position) ||
    (value.priority !== null && !Number.isInteger(value.priority)) ||
    ![value.parentId, value.sourceId].every(id => id === null || (typeof id === 'string' && id.length > 0))
  ) {
    throw Error(t('收到无效的卡片内容。'));
  }
  const anchor = value.anchor;
  if (
    anchor !== null &&
    (!anchor ||
      ![anchor.quote, anchor.prefix, anchor.suffix].every(text => typeof text === 'string') ||
      (anchor.start !== undefined && !Number.isSafeInteger(anchor.start)) ||
      (anchor.section !== undefined && !['question', 'answer'].includes(anchor.section)) ||
      (anchor.highlight !== undefined && !['extract', 'cloze', 'topic'].includes(anchor.highlight)) ||
      (anchor.stamp !== undefined && typeof anchor.stamp !== 'string') ||
      (anchor.ranges !== undefined &&
        (!Array.isArray(anchor.ranges) ||
          anchor.ranges.some(
            range =>
              !range ||
              !Number.isSafeInteger(range.start) ||
              !Number.isSafeInteger(range.end) ||
              range.start < 0 ||
              range.end < range.start,
          ))))
  ) {
    throw Error(t('收到无效的提取锚点。'));
  }
}

function sanitizeContent(value: CardContent | null): CardContent | null {
  if (!value) return null;
  const anchor = value.anchor;
  return {
    kind: value.kind,
    parentId: value.parentId,
    sourceId: value.sourceId,
    title: value.title,
    content: value.content,
    answer: value.answer,
    position: value.position,
    priority: value.priority,
    anchor: anchor
      ? {
          quote: anchor.quote,
          prefix: anchor.prefix,
          suffix: anchor.suffix,
          start: anchor.start,
          section: anchor.section,
          highlight: anchor.highlight,
          ...(Array.isArray(anchor.ranges) && anchor.ranges.length
            ? { ranges: anchor.ranges.map(range => ({ start: range.start, end: range.end })) }
            : {}),
          ...(typeof anchor.stamp === 'string' && anchor.stamp ? { stamp: anchor.stamp } : {}),
        }
      : null,
  };
}

function normalizeContent(value: CardContent | null, withRanges = true): CardContent | null {
  const content = sanitizeContent(value);
  if (!content) return null;
  const anchor = content.anchor;
  if (!anchor) return content;
  const core = {
    quote: anchor.quote,
    prefix: anchor.prefix,
    suffix: anchor.suffix,
    start: anchor.start,
    section: anchor.section,
    highlight: anchor.highlight,
  };
  const ranges =
    withRanges && Array.isArray(anchor.ranges) && anchor.ranges.length
      ? anchor.ranges.map(range => ({ start: range.start, end: range.end }))
      : null;
  return { ...content, anchor: ranges ? { ...core, ranges } : core };
}

function versionId(
  nodeId: string,
  orderedParents: readonly string[],
  value: CardContent | null,
  withRanges: boolean,
): string {
  return createHash('sha256')
    .update(JSON.stringify(['ir-card-content-v1', nodeId, orderedParents, normalizeContent(value, withRanges)]))
    .digest('hex');
}

export function contentVersionCandidates(
  nodeId: string,
  parents: readonly string[],
  value: CardContent | null,
): string[] {
  const orderedParents = [...new Set(parents)].sort();
  return [
    ...new Set([versionId(nodeId, orderedParents, value, true), versionId(nodeId, orderedParents, value, false)]),
  ];
}

export function makeContentVersion(
  nodeId: string,
  parents: readonly string[],
  value: CardContent | null,
  createdAt?: number,
): ContentVersion {
  const orderedParents = [...new Set(parents)].sort();
  const content = sanitizeContent(value);
  const id = versionId(nodeId, orderedParents, value, true);
  return createdAt === undefined
    ? { id, nodeId, parents: orderedParents, value: content }
    : { id, nodeId, parents: orderedParents, value: content, createdAt };
}

export interface VersionTopology {
  id: string;
  nodeId: string;
  parents: string[];
  createdAt?: number;
}

export function inspectVersionGraph(
  nodeId: string,
  rows: readonly VersionTopology[],
): { missing: string[]; headIds: string[] } {
  const known = new Set<string>();
  const superseded = new Set<string>();
  for (const row of rows) {
    if (row.nodeId !== nodeId) throw Error(t('卡片版本与校验值不一致。'));
    known.add(row.id);
    for (const parent of row.parents) superseded.add(parent);
  }
  const missing = [...superseded].filter(id => !known.has(id)).sort();
  const headIds = [...known].filter(id => !superseded.has(id)).sort((left, right) => left.localeCompare(right));
  return { missing, headIds };
}

export function pickConflictHead(
  heads: readonly ContentVersion[],
  missing: readonly string[],
  expectedHeads: readonly string[],
  choice: string,
): ContentVersion {
  const ids = heads.map(version => version.id).sort();
  const expected = [...new Set(expectedHeads)].sort();
  if (
    missing.length ||
    ids.length < 2 ||
    ids.length !== expected.length ||
    ids.some((id, index) => id !== expected[index])
  ) {
    throw Error(t('卡片版本已经变化，请重新查看冲突详情。'));
  }
  const selected = heads.find(version => version.id === choice);
  if (!selected) throw Error(t('所选卡片版本无效。'));
  return selected;
}

export function inspectContentVersions(nodeId: string, versions: readonly ContentVersion[]) {
  const known = new Map<string, ContentVersion>();
  const superseded = new Set<string>();
  for (const version of versions) {
    const expected = makeContentVersion(nodeId, version.parents, version.value, version.createdAt);

    if (
      version.nodeId !== nodeId ||
      (expected.id !== version.id &&
        !contentVersionCandidates(nodeId, version.parents, version.value).includes(version.id))
    )
      throw Error(t('卡片版本与校验值不一致。'));
    known.set(version.id, expected.id === version.id ? expected : { ...expected, id: version.id });
    for (const parent of expected.parents) superseded.add(parent);
  }
  const missing = [...superseded].filter(id => !known.has(id)).sort();
  const heads = [...known.values()]
    .filter(version => !superseded.has(version.id))
    .sort((a, b) => a.id.localeCompare(b.id));
  return { missing, heads };
}

export function mergeContentVersions(nodeId: string, heads: readonly ContentVersion[]): ContentVersion {
  if (heads.length < 2) throw Error(t('合并至少需要两个卡片版本。'));
  const newest = [...heads].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0) || b.id.localeCompare(a.id))[0];
  return makeContentVersion(
    nodeId,
    heads.map(head => head.id),
    newest.value,
  );
}

export function chooseContentVersion(
  nodeId: string,
  versions: readonly ContentVersion[],
  expectedHeads: readonly string[],
  choice: string,
) {
  const { missing, heads } = inspectContentVersions(nodeId, versions);
  const selected = pickConflictHead(heads, missing, expectedHeads, choice);
  return makeContentVersion(nodeId, heads.map(version => version.id).sort(), selected.value);
}
