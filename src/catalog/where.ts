/** 将卡片状态与搜索条件编译为带参数的 SQL 条件。 */
import { offsetStudyDayStart, propDueBounds } from '../core/study-day';
import { t } from '../core/i18n';
import { parseCardSearch, prefixClauses, escapeLikeText } from '../core/search-filter';
import { isReviewDeckId, isSystemFolderId, type CatalogStatus, type NodeKind } from '../core/model';
import { parseSearch } from './search-syntax';
import type { SearchTerm } from './search-syntax';

export const due = `CASE WHEN n.kind='cloze' AND (r.enabled=1 OR COALESCE(s.enabled,0)=0) THEN r.due_at ELSE s.due_at END`;

export const stateExpr = `CASE
  WHEN EXISTS(SELECT 1 FROM node_tags ht WHERE ht.node_id=n.id AND ht.tag='hold') THEN 'hold'
  WHEN (CASE WHEN r.enabled=1 THEN r.buried_until WHEN s.enabled=1 THEN s.buried_until END)>? THEN 'buried'
  WHEN n.kind='cloze' AND r.enabled=1 THEN CASE
    WHEN n.id IN (SELECT value FROM json_each(?)) THEN 'blocked'
    WHEN r.stage=0 THEN 'new' WHEN r.stage IN(1,3) THEN 'learning' ELSE 'review' END
  WHEN s.enabled=1 THEN CASE WHEN n.kind='cloze' AND (r.stage>0 OR EXISTS(
    SELECT 1 FROM settings o WHERE o.key='todoOrigin:'||n.id AND json_extract(o.value,'$.paused')=1
  )) THEN 'suspended' ELSE 'push' END
  WHEN (SELECT action FROM reading_log WHERE node_id=n.id AND undone_at IS NULL
    ORDER BY reviewed_at DESC,rowid DESC LIMIT 1)='dismiss' THEN 'completed'
  WHEN r.node_id IS NULL AND s.node_id IS NULL THEN 'unscheduled'
  ELSE 'suspended' END`;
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
  'unscheduled',
  'completed',
  'blocked',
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
  blockedJson?: () => string;

  dayStartHour(actual?: boolean): number;
}
export interface WhereInput {
  query: string;
  kinds: NodeKind[];
  statuses: CatalogStatus[];
  tags?: string[];
  tagMode?: 'and' | 'or';
  folderId?: string | null;
  conflictIds: string[];
}
const escapeLike = (value: string) => '%' + escapeLikeText(value) + '%';

/** 编译单个自由文本词：≥3 字符走 trigram FTS 候选与标签并集，短词走四列 LIKE 与标签并集。 */
function compileFreeTextTerm(term: SearchTerm): { clause: string; values: string[] } | null {
  const cleanTerm = term.value.replaceAll('\0', '');
  if (!cleanTerm) return null;
  const not = term.negated ? 'NOT ' : '';
  const value = escapeLike(cleanTerm);
  if (Array.from(cleanTerm).length >= 3) {
    const ftsPhrase = '"' + cleanTerm.replaceAll('"', '""') + '"';
    const candidateSql = `n.rowid IN(SELECT rowid FROM nodes_substrings WHERE nodes_substrings MATCH ? UNION SELECT tn.rowid FROM node_tags t JOIN nodes tn ON tn.id=t.node_id WHERE t.tag LIKE ? ESCAPE '\\')`;
    return { clause: `${not}(${candidateSql})`, values: [ftsPhrase, value] };
  }
  const like = `(n.title LIKE ? ESCAPE '\\' OR n.content LIKE ? ESCAPE '\\' OR n.answer LIKE ? ESCAPE '\\' OR n.id LIKE ? ESCAPE '\\')`;
  const tagged = `EXISTS(SELECT 1 FROM node_tags t WHERE t.node_id=n.id AND t.tag LIKE ? ESCAPE '\\')`;
  return { clause: `${not}(${like} OR ${tagged})`, values: [value, value, value, value, value] };
}

export function buildWhere(
  context: WhereContext,
  input: WhereInput,
): { where: string; args: Array<string | number | null> } {
  const conditions: string[] = [],
    args: Array<string | number | null> = [];

  const statusCondition = (status: CatalogStatus, values: typeof args): string => {
    if (status === 'conflict') {
      values.push(JSON.stringify(input.conflictIds));
      return 'n.id IN (SELECT value FROM json_each(?))';
    }
    if (status === 'empty') return '0';
    if (status === 'leech') return "EXISTS(SELECT 1 FROM node_tags t WHERE t.node_id=n.id AND t.tag='leech')";
    const now = context.now();
    values.push(now, context.blockedJson?.() ?? '[]');
    if (status === 'due') {
      values.push(now);
      return `(${stateExpr} IN ('new','learning','review') AND r.due_at<=?)`;
    }
    // 待办暂停仍在待办队列内，保留更细的行状态，并排除已搁置和留存。
    if (status === 'push') return `(s.enabled=1 AND ${stateExpr} IN ('push','suspended'))`;
    values.push(status);
    return `(${stateExpr}=?)`;
  };
  const live = "n.deleted_at IS NULL AND n.kind!='folder'";
  if (input.statuses.length) {
    const filters = input.statuses.map(status => {
      const filter = statusCondition(status, args);
      return status === 'conflict' ? filter : `(${live} AND ${filter})`;
    });
    conditions.push('(' + filters.join(' OR ') + ')');
  } else conditions.push(live);
  if (input.kinds.length) {
    conditions.push(`n.kind IN (${input.kinds.map(() => '?').join(',')})`);
    args.push(...input.kinds);
  }
  if (input.tags?.length) {
    const tagParts = input.tags.map(tag => {
      args.push(tag, escapeLikeText(tag) + '::%', escapeLikeText(tag) + '/%');
      return `EXISTS(SELECT 1 FROM node_tags t WHERE t.node_id=n.id AND (t.tag=? OR t.tag LIKE ? ESCAPE '\\' OR t.tag LIKE ? ESCAPE '\\'))`;
    });
    conditions.push('(' + tagParts.join(input.tagMode === 'or' ? ' OR ' : ' AND ') + ')');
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
        values: Array<string | number | null> = [];
      const freeText: SearchTerm[] = [];
      for (const term of group) {
        if (term.field === '') {
          freeText.push(term);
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
          if (term.value === 'topic' || term.value === 'material' || term.value === 'cloze') {
            parts.push(`${not}(n.kind=?)`);
            values.push(term.value);
          } else {
            parts.push(`${not}(${statusCondition(term.value as CatalogStatus, values)})`);
          }
        } else if (term.field === 'prop' && term.key) {
          if (term.key === 'due') {
            const guard = `NOT EXISTS(SELECT 1 FROM node_tags ht WHERE ht.node_id=n.id AND ht.tag='hold')
              AND ((n.kind='cloze' AND r.enabled=1 AND r.due_at>0)
                OR (n.kind<>'cloze' AND s.enabled=1 AND s.due_at>0))`;
            const bounds = propDueBounds(context.now(), context.dayStartHour(), term.op ?? '=', Number(term.value));
            if (bounds.kind === 'alwaysFalse') {
              parts.push(`${not}(0)`);
              continue;
            }
            if (bounds.kind === 'alwaysTrue') {
              parts.push(`${not}(${guard})`);
              continue;
            }
            if (bounds.kind === 'range') {
              parts.push(`${not}(${guard} AND ${due}>=? AND ${due}<?)`);
              values.push(bounds.minInclusive, bounds.maxExclusive);
            } else if (bounds.kind === 'outsideRange') {
              parts.push(`${not}(${guard} AND (${due}<? OR ${due}>=?))`);
              values.push(bounds.minInclusive, bounds.maxExclusive);
            } else if (bounds.kind === 'atLeast') {
              parts.push(`${not}(${guard} AND ${due}>=?)`);
              values.push(bounds.minInclusive);
            } else {
              parts.push(`${not}(${guard} AND ${due}<?)`);
              values.push(bounds.maxExclusive);
            }
            continue;
          }
          const column: Record<string, string> = {
            ivl: 'COALESCE(r.scheduled_days,0)',
            reps: 'COALESCE(r.reps,0)',
            lapses: 'COALESCE(r.lapses,0)',
            ease: 'COALESCE(r.difficulty,0)',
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
          values.push(offsetStudyDayStart(context.now(), context.dayStartHour(), 1 - Math.min(days, 365000)));
          if (rating) values.push(rating);
        } else if (term.field === 'added' || term.field === 'edited') {
          const days = Math.max(1, Math.floor(Number(term.value) || 1));
          const column = term.field === 'added' ? 'n.created_at' : 'n.updated_at';
          parts.push(`${not}(${column}>=?)`);
          values.push(
            new Date(
              offsetStudyDayStart(context.now(), context.dayStartHour(true), 1 - Math.min(days, 365000)),
            ).toISOString(),
          );
        }
      }

      for (const term of freeText) {
        const compiledTerm = compileFreeTextTerm(term);
        if (!compiledTerm) continue;
        parts.push(compiledTerm.clause);
        values.push(...compiledTerm.values);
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
