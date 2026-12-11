/** 将卡片状态与搜索条件编译为带参数的 SQL 条件。 */
import { t } from '../core/i18n';
import { parseCardSearch, prefixClauses, escapeLikeText } from '../core/search-filter';
import { isReviewDeckId, isSystemFolderId, type CatalogStatus, type NodeKind } from '../core/model';
import { parseSearch } from './search-syntax';
import type { SearchTerm } from './search-syntax';

export const enabled = `CASE WHEN n.kind='cloze' THEN COALESCE(r.enabled,1) ELSE COALESCE(s.enabled,1) END`;
export const stage = `CASE WHEN n.kind='cloze' THEN COALESCE(r.stage,0) WHEN COALESCE(s.reps,0)=0 THEN 0 ELSE 2 END`;
export const due = `CASE WHEN n.kind='cloze' THEN r.due_at ELSE s.due_at END`;
export const activeBuriedUntil = `(CASE WHEN n.kind='cloze' AND COALESCE(r.enabled,0)=1 THEN MAX(COALESCE(r.buried_until,0),COALESCE(r.due_at,0)) ELSE COALESCE(s.buried_until,0) END)`;

export const stateExpr = `CASE WHEN n.study_ready=0 THEN 'empty'
  WHEN EXISTS(SELECT 1 FROM node_tags ht WHERE ht.node_id=n.id AND ht.tag='hold') THEN 'hold'
  WHEN ${enabled}=1 AND EXISTS(SELECT 1 FROM node_tags bt WHERE bt.node_id=n.id AND bt.tag='buried') AND ${activeBuriedUntil}>? THEN 'buried'
  WHEN s.enabled=1 AND(n.kind!='cloze' OR COALESCE(r.enabled,0)=0) THEN 'push'
  WHEN (${enabled})=0 THEN 'suspended'
  WHEN (${stage})=0 THEN 'new' WHEN (${stage}) IN(1,3) THEN 'learning' ELSE 'review' END`;
export const from = `FROM nodes n LEFT JOIN nodes f ON f.id=n.folder_id
 LEFT JOIN review_cards r ON r.node_id=n.id LEFT JOIN reading_state s ON s.node_id=n.id`;

export function containerIds(table: 'nodes' | 'review_decks' | 'system_folders', match: 'id' | 'path'): string {
  const folder = table === 'nodes' ? " AND c.kind='folder'" : '';
  if (match === 'id')
    return `WITH RECURSIVE descendants(id) AS (
    SELECT c.id FROM ${table} c WHERE c.id=? AND c.deleted_at IS NULL${folder}
    UNION ALL SELECT c.id FROM ${table} c JOIN descendants p ON c.parent_id=p.id WHERE c.deleted_at IS NULL${folder}
  ) SELECT id FROM descendants`;
  return `WITH RECURSIVE paths(id,path,title) AS (
    SELECT c.id,c.title,c.title FROM ${table} c WHERE c.parent_id IS NULL AND c.deleted_at IS NULL${folder}
    UNION ALL SELECT c.id,p.path||' / '||c.title,c.title FROM ${table} c JOIN paths p ON c.parent_id=p.id
      WHERE c.deleted_at IS NULL${folder}
  ) SELECT id FROM paths WHERE title LIKE ? ESCAPE '\\' OR path LIKE ? ESCAPE '\\'`;
}

export const STATUS_VALUES: CatalogStatus[] = [
  'new',
  'learning',
  'review',
  'hold',
  'buried',
  'due',
  'suspended',
  'empty',
  'push',
  'leech',
  'conflict',
];
export const SORT_KEYS = ['created', 'updated', 'title', 'due', 'kind', 'folder', 'state', 'reps'];

export interface WhereContext {
  now(): number;

  dayStartNow(): number;
}
export interface WhereInput {
  query: string;
  kinds: NodeKind[];
  statuses: CatalogStatus[];
  folderId?: string | null;
  conflictIds: string[];
}
export function buildWhere(context: WhereContext, input: WhereInput): { where: string; args: any[] } {
  const conditions: string[] = [],
    args: any[] = [];
  const escapeLike = (value: string) => '%' + escapeLikeText(value) + '%';

  const statusCondition = (status: CatalogStatus): string => {
    if (status === 'conflict') {
      args.push(JSON.stringify(input.conflictIds));
      return 'n.id IN (SELECT value FROM json_each(?))';
    }
    const parts = ['n.deleted_at IS NULL', "n.kind!='folder'"];
    if (status === 'suspended') parts.push(`(${enabled})=0`);
    else if (status === 'push') parts.push("s.enabled=1 AND(n.kind!='cloze' OR r.enabled=0)");
    else if (status === 'hold') parts.push("n.id IN(SELECT node_id FROM node_tags WHERE tag='hold')");
    else if (status === 'buried')
      parts.push("EXISTS(SELECT 1 FROM node_tags t WHERE t.node_id=n.id AND t.tag='buried')");
    else if (status === 'leech') parts.push("EXISTS(SELECT 1 FROM node_tags t WHERE t.node_id=n.id AND t.tag='leech')");
    else if (status === 'empty') parts.push('n.study_ready=0');
    else {
      parts.push(`n.kind='cloze' AND n.study_ready=1 AND r.enabled=1`);
      if (status === 'due') {
        parts.push(`(${due})<=?`);
        args.push(context.now());
      } else parts.push(`(${stage}) ${status === 'new' ? '=0' : status === 'learning' ? 'IN(1,3)' : '=2'}`);
    }
    return '(' + parts.join(' AND ') + ')';
  };
  if (input.statuses.length) conditions.push('(' + input.statuses.map(statusCondition).join(' OR ') + ')');
  else conditions.push('n.deleted_at IS NULL', "n.kind!='folder'");
  if (input.kinds.length) {
    conditions.push(`n.kind IN (${input.kinds.map(() => '?').join(',')})`);
    args.push(...input.kinds);
  }

  const prefix = parseCardSearch(input.query);
  const prefixFilters = prefixClauses(prefix, 'n');
  conditions.push(...prefixFilters.clauses);
  args.push(...prefixFilters.args);
  if (input.folderId) {
    const folderId = String(input.folderId);
    if (isReviewDeckId(folderId))
      conditions.push(`n.kind='cloze' AND r.review_deck_id IN(${containerIds('review_decks', 'id')})`);
    else if (isSystemFolderId(folderId))
      conditions.push(`n.kind='material' AND EXISTS(
      SELECT 1 FROM system_cards sc WHERE sc.node_id=n.id AND sc.folder_id IN(${containerIds('system_folders', 'id')}))`);
    else conditions.push(`n.folder_id IN(${containerIds('nodes', 'id')})`);
    args.push(folderId);
  }

  const parsed = parseSearch(prefix.text);

  const terms: SearchTerm[] = parsed.error
    ? prefix.text.trim()
      ? [{ field: '', value: prefix.text.trim(), negated: false }]
      : []
    : parsed.terms;

  const groups: SearchTerm[][] = [];
  let pending: SearchTerm[] = [];
  for (const term of terms) {
    if (term.value === '__OR__') {
      if (pending.length) groups.push(pending);
      pending = [];
      continue;
    }
    pending.push(term);
  }
  if (pending.length) groups.push(pending);
  const compiled = groups
    .map(group => {
      const parts: string[] = [],
        values: any[] = [];
      const freeText: string[] = [];
      for (const term of group) {
        if (term.field === '') {
          freeText.push(term.value);
          continue;
        }
        const not = term.negated ? 'NOT ' : '';
        if (term.field === 'deck') {
          parts.push(`${not}(COALESCE(n.folder_id IN(${containerIds('nodes', 'path')}),0)
          OR (n.kind='cloze' AND COALESCE(r.review_deck_id IN(${containerIds('review_decks', 'path')}),0)))`);
          const filter = escapeLike(term.value);
          values.push(filter, filter, filter, filter);
        } else if (term.field === 'tag') {
          parts.push(`${not}EXISTS(SELECT 1 FROM node_tags t WHERE t.node_id=n.id AND t.tag LIKE ? ESCAPE '\\')`);
          values.push(escapeLike(term.value));
        } else if (term.field === 'is') {
          const now = context.now();
          const map: Record<string, { sql: string; args?: number[] }> = {
            new: { sql: "n.kind='cloze' AND r.stage=0" },
            learning: { sql: "n.kind='cloze' AND r.stage IN(1,3)" },
            review: { sql: "n.kind='cloze' AND r.stage=2" },
            suspended: { sql: "n.kind='cloze' AND r.enabled=0" },
            buried: { sql: `${activeBuriedUntil}>?`, args: [now] },
            due: { sql: "n.kind='cloze' AND r.due_at<=?", args: [now] },
          };
          const entry = map[term.value];
          parts.push(`${not}(${entry?.sql ?? '1=0'})`);

          if (entry?.args) values.push(...entry.args);
        } else if (term.field === 'prop' && term.key) {
          const column: Record<string, string> = {
            ivl: 'COALESCE(r.scheduled_days,0)',
            reps: 'COALESCE(r.reps,0)',
            lapses: 'COALESCE(r.lapses,0)',
            ease: 'COALESCE(r.difficulty,0)',
            due: 'r.due_at',
          };
          const expr = column[term.key];
          if (expr) {
            parts.push(`${not}(${expr} ${term.op ?? '='} ?)`);
            values.push(Number(term.value));
          }
        } else if (term.field === 'review') {
          parts.push(`${not}(n.kind='cloze' AND COALESCE(r.reps,0) ${term.op ?? '<='} ?)`);
          values.push(Number(term.value));
        } else if (term.field === 'rated') {
          const [daysText, ratingText] = term.value.split(':');
          const days = Math.max(1, Math.floor(Number(daysText) || 1));
          const rating = ratingText ? Number(ratingText) : null;
          parts.push(
            `${not}EXISTS(SELECT 1 FROM review_log rl WHERE rl.node_id=n.id AND rl.undone_at IS NULL AND rl.reviewed_at>=?${rating ? ' AND rl.rating=?' : ''})`,
          );
          values.push(context.dayStartNow() - (days - 1) * 86400000);
          if (rating) values.push(rating);
        } else if (term.field === 'added' || term.field === 'edited') {
          const days = Math.max(1, Math.floor(Number(term.value) || 1));
          const column = term.field === 'added' ? 'n.created_at' : 'n.updated_at';
          parts.push(`${not}(${column}>=?)`);
          values.push(new Date(context.dayStartNow() - (days - 1) * 86400000).toISOString());
        }
      }

      for (const term of freeText) {
        const cleanTerm = term.replaceAll('\0', '');
        if (!cleanTerm) continue;
        const characters = Array.from(cleanTerm);
        const value = escapeLike(cleanTerm);
        const like = `(n.title LIKE ? ESCAPE '\\' OR n.content LIKE ? ESCAPE '\\' OR n.answer LIKE ? ESCAPE '\\' OR n.id LIKE ? ESCAPE '\\')`;

        const tagged = `EXISTS(SELECT 1 FROM node_tags t WHERE t.node_id=n.id AND t.tag LIKE ? ESCAPE '\\')`;
        if (characters.length >= 3) {
          const ftsPhrase = '"' + cleanTerm.replaceAll('"', '""') + '"';
          const candidateSql = `n.rowid IN(SELECT rowid FROM nodes_substrings WHERE nodes_substrings MATCH ? UNION SELECT tn.rowid FROM node_tags t JOIN nodes tn ON tn.id=t.node_id WHERE t.tag LIKE ? ESCAPE '\\')`;
          parts.push(`(${candidateSql})`);
          values.push(ftsPhrase, value);
          continue;
        }
        parts.push(`(${like} OR ${tagged})`);
        values.push(value, value, value, value, value);
      }
      return { clause: parts.join(' AND '), values };
    })
    .filter(group => group.clause);
  if (compiled.length === 1) {
    conditions.push(compiled[0].clause);
    args.push(...compiled[0].values);
  } else if (compiled.length > 1) {
    conditions.push('(' + compiled.map(group => '(' + group.clause + ')').join(' OR ') + ')');
    for (const group of compiled) args.push(...group.values);
  }

  if (!conditions.length) throw Error(t('筛选条件无效。'));
  return { where: 'WHERE ' + conditions.join(' AND '), args };
}
