/** 普通多次编辑或同图编辑与删除分叉时，区分本机裁决和异机副本。 */
import { complexImageMarkers, type ComplexImageMarker } from '../../core/complex-image-markers';
import { bindTodoStart } from '../op-reducers';
import { readEditChoice, readLocalVersionIds, readVersionGraph, readVersionsSince } from '../store';
import type { ContentJournal } from './content-journal';
import {
  CONTENT_BATCH_SIZE,
  makeContentVersion,
  validateContentVersion,
  type CardContent,
  type ContentVersion,
} from './content-versions';

const key = (id: string) => `syncContentEditChoice:${id}` as const;
type Choice = {
  nodeId: string;
  deletionId: string;
  editId: string;
  selectedId: string;
  headId: string;
  start: string | null;
  seq: number;
  indexId: string;
};

type ChoiceWriter = {
  getSetting(name: 'syncContentSequence' | 'syncContentIndexId'): unknown;
  setSetting(name: ReturnType<typeof key>, value: Choice): void;
};

// 仅在本机 choose 新插入版本的事务中记录。序号与索引代次防止清理后重收同一摘要冒充选择。
export function rememberEditChoice(
  db: ChoiceWriter,
  heads: readonly ContentVersion[],
  head: ContentVersion,
  selectedId: string,
): void {
  if (heads.length !== 2) return;
  const deletion = heads.find(v => v.value === null);
  const edit = heads.find(v => v.value !== null);
  if (!deletion || !edit || deletion.parents.length !== 1 || edit.parents.length !== 1) return;
  if (deletion.parents[0] === edit.parents[0] && (!edit.value || !hasImageMarker(edit.value))) return;
  const indexId = db.getSetting('syncContentIndexId');
  const seq = db.getSetting('syncContentSequence');
  if (typeof indexId !== 'string' || !indexId || typeof seq !== 'number' || !Number.isSafeInteger(seq)) return;
  db.setSetting(key(head.nodeId), {
    nodeId: head.nodeId,
    deletionId: deletion.id,
    editId: edit.id,
    selectedId,
    headId: head.id,
    start: edit.value?.todoStart?.checksum ?? null,
    seq,
    indexId,
  });
}

type ChoiceReader = Parameters<typeof readLocalVersionIds>[0] &
  Parameters<typeof readEditChoice>[0] &
  Parameters<typeof readVersionGraph>[0] &
  Parameters<typeof readVersionsSince>[0] & {
    getSetting(name: 'syncContentIndexId'): unknown;
  };

export function hasImageMarker(value: CardContent): boolean {
  return [value.content, value.answer].some(text => /\uFFFC|\[\[asset:/iu.test(text));
}

function hasOcclusionMarker(sections: readonly (readonly ComplexImageMarker[])[]): boolean {
  return sections.some(section =>
    section.some(
      marker =>
        (marker.mask !== undefined && marker.mask !== null) || (Array.isArray(marker.boxes) && marker.boxes.length > 0),
    ),
  );
}

function canonicalAnchor(anchor: CardContent['anchor']): string {
  if (!anchor) return 'null';
  const ranges =
    Array.isArray(anchor.ranges) && anchor.ranges.length
      ? anchor.ranges.map(range => ({ start: range.start, end: range.end }))
      : undefined;
  const stamp = typeof anchor.stamp === 'string' && anchor.stamp ? anchor.stamp : undefined;
  return JSON.stringify({
    quote: anchor.quote,
    prefix: anchor.prefix,
    suffix: anchor.suffix,
    start: anchor.start,
    section: anchor.section,
    highlight: anchor.highlight,
    ...(ranges ? { ranges } : {}),
    ...(stamp ? { stamp } : {}),
  });
}

// 每个版本分别核对两区标记，不允许更换图片、遮挡框后再改回、换区或省去重复项。
function layout(value: CardContent): string | null {
  if (
    value.kind === 'folder' ||
    value.todoAdjustment !== undefined ||
    value.kindTransition !== undefined ||
    !(value.title.trim() || value.content.trim() || value.answer.trim())
  )
    return null;
  if (!hasImageMarker(value)) return value.sourceId === null && value.anchor === null ? '' : null;
  const sections = complexImageMarkers(value);
  if (!sections || !sections.some(section => section.length)) return null;
  if (!hasOcclusionMarker(sections) && (value.sourceId !== null || value.anchor !== null)) return null;
  return JSON.stringify(sections.map(section => section.map(m => m.raw)));
}

function matchesEdit(
  original: CardContent,
  expected: string,
  expectedAnchor: string,
  version: ContentVersion,
): boolean {
  const value = version.value;
  const seed = original.todoStart;
  return (
    !!value &&
    layout(value) === expected &&
    value.kind === original.kind &&
    value.parentId === original.parentId &&
    value.sourceId === original.sourceId &&
    canonicalAnchor(value.anchor) === expectedAnchor &&
    value.position === original.position &&
    value.priority === original.priority &&
    value.priorityScale === original.priorityScale &&
    value.todoStart?.checksum === (seed && bindTodoStart(version.id, seed).checksum)
  );
}

// 从编辑头逆向逐档核对。唯一完整头的两个父版本分别是 D、En；除共同起点前史，
// 其余每一步都只能有一个父版本。遇到中间合并、改位置或起点漂移即退出。
export function inspectEditChoice(
  db: ChoiceReader,
  journal: Pick<ContentJournal, 'readVersions'>,
  parent: ContentVersion,
  deletionId: string,
  edit: ContentVersion,
  head: ContentVersion,
): 'local' | 'mirror' | false {
  const { nodeId } = parent;
  const original = parent.value;
  if (!original) return false;
  const expected = layout(original);
  if (expected === null) return false;
  const expectedAnchor = canonicalAnchor(original.anchor);
  const local = readLocalVersionIds(db, nodeId);
  if (local?.version_id !== head.id || local.applied_version_id !== head.id) return false;
  const choice = readEditChoice(db, nodeId) as Choice | null | undefined;
  if (choice !== undefined) {
    if (
      !choice ||
      choice.nodeId !== nodeId ||
      choice.headId !== head.id ||
      choice.editId !== edit.id ||
      choice.deletionId !== deletionId ||
      choice.selectedId !== (head.value ? edit.id : deletionId) ||
      choice.start !== (edit.value?.todoStart?.checksum ?? null) ||
      typeof choice.indexId !== 'string' ||
      !choice.indexId ||
      choice.indexId !== db.getSetting('syncContentIndexId') ||
      !Number.isSafeInteger(choice.seq) ||
      choice.seq < 1
    )
      return false;
    const [row] = readVersionsSince(db, choice.seq - 1, 1);
    if (row?.seq !== choice.seq || row.version_id !== head.id) return false;
  }
  // 先用轻量版本图截取链，再按上限分批取正文，避免每一档重查一次数据库。
  const graph = new Map(readVersionGraph(db, nodeId).map(row => [row.version_id, JSON.parse(row.parents) as string[]]));
  const ids: string[] = [];
  const visited = new Set<string>();
  for (let id = edit.id; id !== parent.id; ) {
    const parents = graph.get(id);
    if (!parents || parents.length !== 1 || visited.has(id)) return false;
    visited.add(id);
    ids.push(id);
    id = parents[0];
  }
  if (ids.length < (expected ? 1 : 2)) return false;
  for (let offset = 0; offset < ids.length; offset += CONTENT_BATCH_SIZE) {
    const batch = ids.slice(offset, offset + CONTENT_BATCH_SIZE);
    const versions = journal.readVersions(batch);
    if (versions.length !== batch.length) return false;
    for (const [i, current] of versions.entries()) {
      const value = current.value;
      if (
        !value ||
        current.nodeId !== nodeId ||
        current.id !== batch[i] ||
        current.parents.length !== 1 ||
        current.parents[0] !== (ids[offset + i + 1] ?? parent.id)
      )
        return false;
      validateContentVersion(current);
      if (
        !matchesEdit(original, expected, expectedAnchor, current) ||
        makeContentVersion(nodeId, current.parents, value).id !== current.id
      )
        return false;
    }
  }
  return choice ? 'local' : 'mirror';
}
