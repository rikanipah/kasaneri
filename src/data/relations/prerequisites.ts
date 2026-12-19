/** 先修依赖写库校验与关联候选卡片路径搜索。 */
import { t } from '../../core/i18n';
import type { CardRelationCandidate } from '../../core/model';
import { escapeLikeText, parseCardSearch, prefixClauses } from '../../core/search-filter';
import type { Repository } from '../database';

const requiredSql =
  "SELECT 1 FROM card_dependency_overrides WHERE prerequisite_id=? AND dependent_id=? AND mode='require'";
const loopSql = `WITH RECURSIVE edges(prerequisiteId,dependentId) AS (
      SELECT prerequisite_id,dependent_id FROM card_dependency_overrides WHERE mode='require'
    ), descendants(id) AS (
      VALUES (?) UNION SELECT edges.dependentId FROM edges JOIN descendants ON edges.prerequisiteId=descendants.id
    )
    SELECT EXISTS(SELECT 1 FROM descendants WHERE id=?) AS loop`;
const requireSql = `INSERT INTO card_dependency_overrides(prerequisite_id,dependent_id,mode,origin) VALUES(?,?,'require','manual')
      ON CONFLICT(prerequisite_id,dependent_id) DO UPDATE SET mode='require',origin='manual'`;

type Statement = ReturnType<Repository['query']>;
type PrerequisiteWriter = {
  query(sql: typeof requiredSql | typeof loopSql): Pick<Statement, 'get'>;
  query(sql: typeof requireSql): Pick<Statement, 'run'>;
  record(dependentId: string, prerequisiteId: string): void;
};

export function requireMemoryPrerequisite(
  repository: PrerequisiteWriter,
  prerequisiteId: string,
  dependentId: string,
): boolean {
  const required = repository.query(requiredSql).get(prerequisiteId, dependentId);
  if (required) return false;
  const loop = repository.query(loopSql).get(dependentId, prerequisiteId);
  if (loop?.loop) throw Error(t('这条先修关系会形成循环。'));
  repository.query(requireSql).run(prerequisiteId, dependentId);
  repository.record(dependentId, prerequisiteId);
  return true;
}

type ScopeClause = '' | ' AND id=?' | ' AND parent_id=?' | ' AND parent_id IS NULL';
const pathsSql = (filter: string, scopeClause: ScopeClause) =>
  `WITH RECURSIVE paths(id,parent_id,kind,position,path) AS (
          SELECT id,parent_id,kind,position,title FROM nodes WHERE parent_id IS NULL AND deleted_at IS NULL
          UNION ALL
          SELECT n.id,n.parent_id,n.kind,n.position,paths.path||' / '||n.title
          FROM paths JOIN nodes n ON n.parent_id=paths.id AND n.deleted_at IS NULL
        )
        SELECT id,path FROM paths
        WHERE id<>? AND kind<>'folder' AND (NOT ? OR kind='cloze')${filter}${scopeClause} AND lower(path) LIKE ? ESCAPE '\\'
        ORDER BY position DESC,id DESC LIMIT 40` as const;
const candidatesSql = (filter: string, scopeClause: ScopeClause, titleClause: '' | ' AND instr(lower(title),?)>0') =>
  `WITH RECURSIVE candidates AS MATERIALIZED (
        SELECT id,parent_id,title,position FROM nodes
        WHERE deleted_at IS NULL AND kind<>'folder' AND id<>? AND (NOT ? OR kind='cloze')${filter}${scopeClause}${titleClause}
        ORDER BY position DESC,id DESC LIMIT 40
      ), paths(id,parent_id,path) AS (
        SELECT id,parent_id,title FROM candidates
        UNION ALL
        SELECT paths.id,n.parent_id,n.title||' / '||paths.path
        FROM paths JOIN nodes n ON n.id=paths.parent_id AND n.deleted_at IS NULL
      )
      SELECT paths.id,paths.path FROM paths JOIN candidates USING(id)
      WHERE paths.parent_id IS NULL
      ORDER BY candidates.position DESC,candidates.id DESC` as const;

type CandidateReader = Pick<Repository, 'getNode'> & {
  query(sql: ReturnType<typeof pathsSql | typeof candidatesSql>): Pick<Statement, 'all'>;
};

// 动态筛选子句只在此处由统一的前缀解析器生成，调用方不能传入 SQL 片段。
export function bindCandidateReader(repository: CandidateReader) {
  return {
    getNode: (id: string) => repository.getNode(id),
    find(
      id: string,
      parsed: ReturnType<typeof parseCardSearch>,
      onlyTests: boolean,
      scopeClause: ScopeClause,
      scopeArgs: string[],
      keyword: string,
      pathPattern?: string,
    ) {
      if (pathPattern !== undefined) {
        const { clauses, args } = prefixClauses(parsed, 'paths');
        const filter = clauses.map(clause => ' AND ' + clause).join('');
        return repository
          .query(pathsSql(filter, scopeClause))
          .all(id, onlyTests ? 1 : 0, ...args, ...scopeArgs, pathPattern) as CardRelationCandidate[];
      }
      const { clauses, args } = prefixClauses(parsed, 'nodes');
      const filter = clauses.map(clause => ' AND ' + clause).join('');
      const titleClause = keyword ? ' AND instr(lower(title),?)>0' : '';
      return repository
        .query(candidatesSql(filter, scopeClause, titleClause))
        .all(id, onlyTests ? 1 : 0, ...args, ...scopeArgs, ...(keyword ? [keyword] : [])) as CardRelationCandidate[];
    },
  };
}

export function searchRelationCandidates(
  repository: ReturnType<typeof bindCandidateReader>,
  id: string,
  query: string,
  onlyTests = false,
  scope: 'all' | 'parent' | 'child' | 'sibling' = 'all',
): CardRelationCandidate[] {
  const parsed = parseCardSearch(query);
  const keyword = parsed.text.slice(0, 240).trim().toLowerCase();
  const segments = keyword
    .split('/')
    .map(segment => segment.trim())
    .filter(Boolean);
  let scopeClause: ScopeClause = '';
  const scopeArgs: string[] = [];
  if (scope !== 'all') {
    const node = repository.getNode(id);
    if (!node) return [];
    if (scope === 'parent') {
      if (!node.parentId) return [];
      scopeClause = ' AND id=?';
      scopeArgs.push(node.parentId);
    } else if (scope === 'child') {
      scopeClause = ' AND parent_id=?';
      scopeArgs.push(id);
    } else {
      const parentId = node.parentId;
      if (parentId) {
        scopeClause = ' AND parent_id=?';
        scopeArgs.push(parentId);
      } else scopeClause = ' AND parent_id IS NULL';
    }
  }
  if (keyword.includes('/') && segments.length) {
    const pathPattern = '%' + segments.map(escapeLikeText).join('% / %') + (keyword.endsWith('/') ? '% / %' : '%');
    return repository.find(id, parsed, onlyTests, scopeClause, scopeArgs, keyword, pathPattern);
  }
  return repository.find(id, parsed, onlyTests, scopeClause, scopeArgs, keyword);
}

const requiredPrerequisitesSql = `SELECT o.dependent_id AS id,o.prerequisite_id AS prerequisiteId
      FROM card_dependency_overrides o JOIN nodes d ON d.id=o.dependent_id JOIN nodes p ON p.id=o.prerequisite_id
      WHERE o.mode='require' AND d.deleted_at IS NULL AND p.deleted_at IS NULL AND
      (o.dependent_id IN (SELECT value FROM json_each(?)) OR o.prerequisite_id IN (SELECT value FROM json_each(?)))`;

export function listRequiredPrerequisitesForIds(
  repository: {
    readonly query: (sql: typeof requiredPrerequisitesSql) => Pick<ReturnType<Repository['query']>, 'all'>;
  },
  ids: string[],
): Array<{ id: string; prerequisiteId: string }> {
  const selected = JSON.stringify(ids);
  return repository.query(requiredPrerequisitesSql).all(selected, selected) as Array<{
    id: string;
    prerequisiteId: string;
  }>;
}
