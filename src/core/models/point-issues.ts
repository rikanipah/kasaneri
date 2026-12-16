/** 阅读点冲突只读分页类型。 */
export type PointCursor = { cardId: string; pointId: string };
export type Branch = {
  event: string;
  adopted: boolean;
  deleted: boolean;
  name: string | null;
  section: 'answer' | 'question' | null;
  documentMatches: boolean;
  ranges: { start: number; end: number }[] | null;
};
export type PointIssue = PointCursor & {
  title: string;
  cardState: 'active' | 'trash' | 'missing';
  status: 'conflict' | 'missing-history' | 'deferred' | 'invalid';
  missing: string[];
  local: 'point' | 'deleted' | 'unseen' | 'changed';
  branches: Branch[];
};
export type PointPageCursor = { cardId: string; pointId: string | null };
export type PointPage = { items: PointIssue[]; next: PointPageCursor | null };
