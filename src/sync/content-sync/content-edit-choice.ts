/** 普通多次编辑或同图编辑与删除分叉时，区分本机裁决和异机副本。 */
import { t } from '../../core/i18n';
import { callRustDomain } from '../../core/rust-core';
import { readEditChoice, readLocalVersionIds, readVersionGraph, readVersionsSince } from '../store';
import type { ContentJournal } from './content-journal';
import { CONTENT_BATCH_SIZE, type CardContent, type ContentVersion } from './content-versions';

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
  const choice = callRustDomain<{ choice: Choice | null }>('planContentEditChoiceRemember', {
    heads,
    head,
    selectedId,
    indexId: db.getSetting('syncContentIndexId'),
    seq: db.getSetting('syncContentSequence'),
  }).choice;
  if (choice) db.setSetting(key(head.nodeId), choice);
}

type ChoiceReader = Parameters<typeof readLocalVersionIds>[0] &
  Parameters<typeof readEditChoice>[0] &
  Parameters<typeof readVersionGraph>[0] &
  Parameters<typeof readVersionsSince>[0] & {
    getSetting(name: 'syncContentIndexId'): unknown;
  };

export function hasImageMarker(value: CardContent): boolean {
  return callRustDomain<{ result: boolean }>('planContentEditChoiceHasImageMarker', { value }).result;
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
  const local = readLocalVersionIds(db, nodeId) ?? null;
  const choice = readEditChoice(db, nodeId);
  const hasChoice = choice !== undefined;
  const seq =
    hasChoice && choice && typeof choice === 'object' ? (choice as { seq?: unknown }).seq : undefined;
  const sinceRow =
    typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 1
      ? (readVersionsSince(db, seq - 1, 1)[0] ?? null)
      : null;
  const graph = readVersionGraph(db, nodeId).map(row => ({
    versionId: row.version_id,
    parents: JSON.parse(row.parents) as unknown,
  }));
  // 先在共享核心里核对本机指向、选择记录与版本图，再按既有上限分批取正文，避免逐档跨桥。
  const chain = callRustDomain<{ status: 'reject' } | { status: 'verify'; ids: string[] }>(
    'planContentEditChoiceChain',
    {
      nodeId,
      parent,
      deletionId,
      edit,
      head,
      local,
      hasChoice,
      choice: hasChoice ? choice : null,
      indexId: db.getSetting('syncContentIndexId'),
      sinceRow,
      graph,
    },
  );
  if (chain.status !== 'verify') return false;
  const versions: ContentVersion[] = [];
  for (let offset = 0; offset < chain.ids.length; offset += CONTENT_BATCH_SIZE) {
    const batch = chain.ids.slice(offset, offset + CONTENT_BATCH_SIZE);
    const rows = journal.readVersions(batch);
    if (rows.length !== batch.length) return false;
    versions.push(...rows);
  }
  const result = callRustDomain<{
    decision: 'local' | 'mirror' | false | 'error';
    message?: string;
  }>('planContentEditChoiceVerify', { parent, ids: chain.ids, versions, hasChoice });
  if (result.decision === 'error') throw Error(t(result.message ?? ''));
  return result.decision;
}
