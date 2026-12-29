/** 计算内容版本标识，检查父链、合并与冲突候选。 */
import { validAdjustment } from './content-adjustment';
import { validTodoStart, validTransition } from '../op-reducers';
import { t } from '../../core/i18n';
import {
  contentVersionCandidatesFromCore,
  contentVersionFromCore,
  inspectVersionGraphFromCore,
  type VersionTopology,
} from './content-version-core';
import type { CardContent, ContentVersion } from '../../core/model';
import {
  ASCENDING_TODO_PRIORITY_SCALE,
  DEFAULT_PRIORITY,
  isPriorityInteger,
  legacyTodoPriorityToAscending,
} from '../../core/priority-queue';

export type { CardContent, ContentVersion };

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
    !validAdjustment(value) ||
    !validTransition(version.id, value) ||
    !validTodoStart(version.id, value) ||
    (value.priorityScale !== undefined && value.priorityScale !== ASCENDING_TODO_PRIORITY_SCALE) ||
    (value.priorityScale === ASCENDING_TODO_PRIORITY_SCALE
      ? !isPriorityInteger(value.priority)
      : value.priority !== null && !Number.isInteger(value.priority)) ||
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

function isRustInvalidInput(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith('无效的输入参数：');
}

/**
 * 旧版 makeContentVersion 不校验内容语义，非法内容只在 validateContentVersion 阶段拒绝。
 * 共享 Rust 入口会先校验，遇到非法内容时用只含标题的合法载体经同一入口生成确定性编号，
 * 返回的 value 仍保留原始内容，交由既有校验按原顺序报错。
 */
function legacyFallbackContent(value: CardContent): CardContent {
  return {
    kind: 'material',
    parentId: null,
    sourceId: null,
    title: JSON.stringify(value),
    content: '',
    answer: '',
    position: 0,
    priority: null,
    anchor: null,
  };
}

export function contentVersionCandidates(
  nodeId: string,
  parents: readonly string[],
  value: CardContent | null,
): string[] {
  try {
    return contentVersionCandidatesFromCore(nodeId, parents, value);
  } catch (error) {
    if (!isRustInvalidInput(error) || !value) throw error;
    const withRanges = contentVersionFromCore(nodeId, parents, legacyFallbackContent(value)).id;
    const anchor = value.anchor;
    const withoutRanges = anchor
      ? contentVersionFromCore(
          nodeId,
          parents,
          legacyFallbackContent({ ...value, anchor: { ...anchor, ranges: undefined } }),
        ).id
      : withRanges;
    return withRanges === withoutRanges ? [withRanges] : [withRanges, withoutRanges];
  }
}

export function capturePriorityForScale(
  priority: number | null,
  ascending: boolean,
): Pick<CardContent, 'priority' | 'priorityScale'> {
  return ascending
    ? { priority: priority ?? DEFAULT_PRIORITY, priorityScale: ASCENDING_TODO_PRIORITY_SCALE }
    : { priority };
}

/** 只在比较本机物化内容时临时换算旧快照，旧版本的值和哈希不变。 */
export function matchesCapturedContent(nodeId: string, before: ContentVersion, captured: CardContent | null): boolean {
  const ids = contentVersionCandidates(nodeId, before.parents, captured);
  if (ids.includes(before.id)) return true;
  const old = before.value;
  if (
    captured?.priorityScale !== ASCENDING_TODO_PRIORITY_SCALE ||
    !old ||
    old.priorityScale !== undefined ||
    (old.priority !== null && !isPriorityInteger(old.priority, 9))
  )
    return false;
  return contentVersionCandidates(nodeId, before.parents, {
    ...old,
    priority: legacyTodoPriorityToAscending(old.priority),
    priorityScale: ASCENDING_TODO_PRIORITY_SCALE,
  }).some(id => ids.includes(id));
}

export function makeContentVersion(
  nodeId: string,
  parents: readonly string[],
  value: CardContent | null,
  createdAt?: number,
): ContentVersion {
  try {
    return contentVersionFromCore(nodeId, parents, value, createdAt);
  } catch (error) {
    if (!isRustInvalidInput(error) || !value) throw error;
    const fallback = contentVersionFromCore(nodeId, parents, legacyFallbackContent(value), createdAt);
    return { ...fallback, value };
  }
}

export type { VersionTopology };

export function inspectVersionGraph(
  nodeId: string,
  rows: readonly VersionTopology[],
): { missing: string[]; headIds: string[] } {
  try {
    const { missing, headIds } = inspectVersionGraphFromCore(nodeId, rows);
    return { missing, headIds: [...headIds].sort((left, right) => left.localeCompare(right)) };
  } catch (error) {
    if (isRustInvalidInput(error)) throw Error(t('卡片版本与校验值不一致。'));
    throw error;
  }
}

export function assertConflictHeads(
  heads: readonly ContentVersion[],
  missing: readonly string[],
  expectedHeads: readonly string[],
): void {
  const ids = heads.map(version => version.id).sort();
  const expected = [...new Set(expectedHeads)].sort();
  if (
    missing.length ||
    ids.length < 2 ||
    expected.length !== expectedHeads.length ||
    ids.length !== expected.length ||
    ids.some((id, index) => id !== expected[index])
  ) {
    throw Error(t('卡片版本已经变化，请重新查看冲突详情。'));
  }
}

export function pickConflictHead(
  heads: readonly ContentVersion[],
  missing: readonly string[],
  expectedHeads: readonly string[],
  choice: string,
): ContentVersion {
  assertConflictHeads(heads, missing, expectedHeads);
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
