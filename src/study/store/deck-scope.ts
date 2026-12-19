/** 学习域 SQL 牌组/文件夹范围过滤条件与阻塞过滤子句构造。 */
import { isReviewDeckId } from '../../core/model';

export const inDeckOn = (col: string) => `${col} IN(WITH RECURSIVE decks(id) AS(
  SELECT id FROM nodes WHERE id=? AND kind='folder' AND deleted_at IS NULL
  UNION ALL SELECT c.id FROM nodes c JOIN decks p ON c.parent_id=p.id WHERE c.kind='folder' AND c.deleted_at IS NULL
) SELECT id FROM decks)`;
export const inDeck = inDeckOn('n.folder_id');
export const unlocked = 'n.id NOT IN(SELECT value FROM json_each(?))';

const blockedCte = 'WITH blocked_ids(id) AS (SELECT value FROM json_each(?)) ';
export type StudyLock = { cte: '' | typeof blockedCte; clause: string; args: string[] };

export function unlockedFilter(blockedJson: string, idColumn = 'n.id'): StudyLock {
  if (blockedJson === '[]') return { cte: '', clause: '1=1', args: [] };
  return {
    cte: blockedCte,
    clause: `NOT EXISTS(SELECT 1 FROM blocked_ids b WHERE b.id=${idColumn})`,
    args: [blockedJson],
  };
}

export const readingEligible =
  "n.kind<>'folder' AND n.deleted_at IS NULL AND s.enabled=1 AND (n.kind<>'cloze' OR r.enabled=0)";
export const readingReleaseAt = 'MAX(s.due_at,COALESCE(s.buried_until,0))';
export const readingDue = readingEligible + ' AND s.due_at<=? AND COALESCE(s.buried_until,0)<=?';
export const deckScope = (folderId: string | null) =>
  folderId ? { filter: `AND ${inDeck}`, args: [folderId] } : { filter: '', args: [] };
export const deckScopeOn = (col: string, folderId: string | null) =>
  folderId ? { filter: `AND ${inDeckOn(col)}`, args: [folderId] } : { filter: '', args: [] };
export const cardStudyScope = (folderId: string | null) =>
  !folderId || isReviewDeckId(folderId) ? reviewDeckScope(folderId) : deckScopeOn('r.folder_id', folderId);

export const inReviewDeck = `r.review_deck_id IN(WITH RECURSIVE decks(id) AS(
  SELECT id FROM review_decks WHERE id=? AND deleted_at IS NULL
  UNION ALL SELECT c.id FROM review_decks c JOIN decks p ON c.parent_id=p.id WHERE c.deleted_at IS NULL
) SELECT id FROM decks)`;
export const reviewDeckScope = (
  deckId: string | null,
): { filter: '' | `AND ${typeof inReviewDeck}`; args: string[] } =>
  deckId ? { filter: `AND ${inReviewDeck}`, args: [deckId] } : { filter: '', args: [] };

export function studyScope(mode: 'cards' | 'reading', folderId: string | null) {
  return mode === 'cards' && (!folderId || isReviewDeckId(folderId)) ? reviewDeckScope(folderId) : deckScope(folderId);
}
