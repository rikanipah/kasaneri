/** 内容版本纯函数薄适配：哈希、候选与版本图判断交给共享 Rust，TS 不重复实现规则。 */
import { callRustDomain } from '../../core/rust-core';
import type { CardContent, ContentVersion } from '../../core/model';

export type VersionTopology = { id: string; nodeId: string; parents: string[]; createdAt?: number };
export type VersionGraph = { missing: string[]; headIds: string[] };

type AnchorValue = NonNullable<CardContent['anchor']>;
type AdjustmentValue = NonNullable<CardContent['todoAdjustment']>;
type TransitionValue = NonNullable<CardContent['kindTransition']>;
type TodoStartValue = NonNullable<CardContent['todoStart']>;

function prepareAnchor(anchor: AnchorValue | null | undefined): AnchorValue | null {
  if (!anchor) return null;
  return {
    quote: anchor.quote,
    prefix: anchor.prefix,
    suffix: anchor.suffix,
    ...(anchor.start === undefined ? {} : { start: anchor.start }),
    ...(anchor.section === undefined ? {} : { section: anchor.section }),
    ...(anchor.highlight === undefined ? {} : { highlight: anchor.highlight }),
    ...(Array.isArray(anchor.ranges) && anchor.ranges.length
      ? { ranges: anchor.ranges.map(range => ({ start: range.start, end: range.end })) }
      : {}),
    ...(typeof anchor.stamp === 'string' && anchor.stamp ? { stamp: anchor.stamp } : {}),
  };
}

function prepareAdjustment(adjustment: AdjustmentValue): AdjustmentValue {
  const { event, digest, at, priority, anchor, progress, due } = adjustment;
  return { event, digest, at, priority, anchor, progress, due };
}

function prepareTransition(transition: TransitionValue): TransitionValue {
  const { event, before, after, due, reverse, origin, checksum } = transition;
  return { event, before, after, due, reverse, origin, checksum };
}

function prepareTodoStart(todoStart: TodoStartValue): TodoStartValue {
  const { due, origin, checksum } = todoStart;
  return { due, origin, checksum };
}

/** 按旧版载荷字段裁剪输入：忽略多余字段与空 ranges/stamp，保持旧哈希逐字节一致。 */
function prepareContent(value: CardContent | null): CardContent | null {
  if (!value) return null;
  const prepared: CardContent = {
    kind: value.kind,
    parentId: value.parentId,
    sourceId: value.sourceId,
    title: value.title,
    content: value.content,
    answer: value.answer,
    position: value.position,
    priority: value.priority,
    ...(value.todoAdjustment === undefined ? {} : { todoAdjustment: prepareAdjustment(value.todoAdjustment) }),
    ...(value.priorityScale === undefined ? {} : { priorityScale: value.priorityScale }),
    anchor: prepareAnchor(value.anchor),
    ...(value.kindTransition ? { kindTransition: prepareTransition(value.kindTransition) } : {}),
    ...(value.todoStart ? { todoStart: prepareTodoStart(value.todoStart) } : {}),
  };
  return prepared;
}

export function contentVersionFromCore(
  nodeId: string,
  parents: readonly string[],
  value: CardContent | null,
  createdAt?: number,
): ContentVersion {
  const args: { nodeId: string; parents: string[]; value: CardContent | null; createdAt?: number } = {
    nodeId,
    parents: [...parents],
    value: prepareContent(value),
  };
  if (createdAt !== undefined) args.createdAt = createdAt;
  return callRustDomain<ContentVersion>('contentVersion', args);
}

export function contentVersionCandidatesFromCore(
  nodeId: string,
  parents: readonly string[],
  value: CardContent | null,
): string[] {
  return callRustDomain<{ candidates: string[] }>('contentVersionCandidates', {
    nodeId,
    parents: [...parents],
    value: prepareContent(value),
  }).candidates;
}

export function inspectVersionGraphFromCore(nodeId: string, rows: readonly VersionTopology[]): VersionGraph {
  const prepared = rows.map(row => {
    const item: VersionTopology = { id: row.id, nodeId: row.nodeId, parents: [...row.parents] };
    if (row.createdAt !== undefined) item.createdAt = row.createdAt;
    return item;
  });
  return callRustDomain<VersionGraph>('inspectVersionGraph', { nodeId, rows: prepared });
}
