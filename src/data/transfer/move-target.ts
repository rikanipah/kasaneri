/** 只在装配入口绑定源库清理及目标库合入，移动校验不直接持有两个完整仓储。 */
import type { Repository } from '../database';
import { ftsIndexDelete } from '../fts-sync';
import { removeExportedNodes as clean } from './export-cards-cleanup';
import { bindDetachTarget } from './relation-transfer';
import { mergeIntoLibrary } from './merge-library';
import { mergeMovedCards as move, removeExportedNodes as remove } from './move-guard';

function bindCleanup(source: Repository) {
  return clean.bind(null, source, bindDetachTarget(source), ftsIndexDelete.bind(null, source));
}

export function removeExportedNodes(
  source: Repository,
  cards: string[],
  folders: string[],
  proof?: unknown,
  file?: unknown,
) {
  return remove(source, bindCleanup(source), cards, folders, proof, file);
}

export function mergeMovedCards(
  source: Repository,
  target: Repository,
  stage: string,
  name: string,
  input: unknown,
  adoptParameters?: boolean,
  batch?: boolean,
) {
  return move(
    source,
    target,
    bindCleanup(source),
    (dir, label, adopt) => mergeIntoLibrary(target, dir, label, adopt, batch),
    stage,
    name,
    input,
    adoptParameters,
    batch,
  );
}
