/** 先修依赖写库校验与关联候选卡片路径搜索。 */
import { t } from '../../core/i18n';
import type { CardRelationCandidate } from '../../core/model';
import { escapeLikeText, parseCardSearch, prefixClauses } from '../../core/search-filter';
import { recordPrerequisiteRelation } from '../../sync/op-reducers';
import type { Repository } from '../database';

export function requireMemoryPrerequisite(
  repository: Repository,
  prerequisiteId: string,
  dependentId: string,
): boolean {
  const required = repository
    .query("SELECT 1 FROM card_dependency_overrides WHERE prerequisite_id=? AND dependent_id=? AND mode='require'")
    .get(prerequisiteId, dependentId);
  if (required) return false;
  const loop = repository
    .query(
      `WITH RECURSIVE edges(prerequisiteId,dependentId) AS (
      SELECT prerequisite_id,dependent_id FROM card_dependency_overrides WHERE mode='require'
    ), descendants(id) AS (
      VALUES (?) UNION SELECT edges.dependentId FROM edges JOIN descendants ON edges.prerequisiteId=descendants.id
    )
    SELECT EXISTS(SELECT 1 FROM descendants WHERE id=?) AS loop`,
    )
    .get(dependentId, prerequisiteId);
  if (loop?.loop) throw Error(t('这条先修关系会形成循环。'));
  repository
    .query(
      `INSERT INTO card_dependency_overrides(prerequisite_id,dependent_id,mode,origin) VALUES(?,?,'require','manual')
      ON CONFLICT(prerequisite_id,dependent_id) DO UPDATE SET mode='require',origin='manual'`,
    )
    .run(prerequisiteId, dependentId);
  recordPrerequisiteRelation(repository, dependentId, prerequisiteId);
  return true;
}

export function searchRelationCandidates(
  repository: Repository,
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
  let scopeClause = '';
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
    const { clauses, args } = prefixClauses(parsed, 'paths');
    const filter = clauses.map(clause => ' AND ' + clause).join('');
    return repository
      .query(
        `WITH RECURSIVE paths(id,parent_id,kind,position,path) AS (
          SELECT id,parent_id,kind,position,title FROM nodes WHERE parent_id IS NULL AND deleted_at IS NULL
          UNION ALL
          SELECT n.id,n.parent_id,n.kind,n.position,paths.path||' / '||n.title
          FROM paths JOIN nodes n ON n.parent_id=paths.id AND n.deleted_at IS NULL
        )
        SELECT id,path FROM paths
        WHERE id<>? AND kind<>'folder' AND (NOT ? OR kind='cloze')${filter}${scopeClause} AND lower(path) LIKE ? ESCAPE '\\'
        ORDER BY position DESC,id DESC LIMIT 40`,
      )
      .all(id, onlyTests ? 1 : 0, ...args, ...scopeArgs, pathPattern) as unknown as CardRelationCandidate[];
  }

  const { clauses, args } = prefixClauses(parsed, 'nodes');
  const filter = clauses.map(clause => ' AND ' + clause).join('');
  const titleClause = keyword ? ' AND instr(lower(title),?)>0' : '';
  return repository
    .query(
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
      ORDER BY candidates.position DESC,candidates.id DESC`,
    )
    .all(
      id,
      onlyTests ? 1 : 0,
      ...args,
      ...scopeArgs,
      ...(keyword ? [keyword] : []),
    ) as unknown as CardRelationCandidate[];
}

export function listRequiredPrerequisitesForIds(
  repository: Repository,
  ids: string[],
): Array<{ id: string; prerequisiteId: string }> {
  const selected = JSON.stringify(ids);
  return repository
    .query(`SELECT o.dependent_id AS id,o.prerequisite_id AS prerequisiteId
      FROM card_dependency_overrides o JOIN nodes d ON d.id=o.dependent_id JOIN nodes p ON p.id=o.prerequisite_id
      WHERE o.mode='require' AND d.deleted_at IS NULL AND p.deleted_at IS NULL AND
      (o.dependent_id IN (SELECT value FROM json_each(?)) OR o.prerequisite_id IN (SELECT value FROM json_each(?)))`)
    .all(selected, selected) as Array<{ id: string; prerequisiteId: string }>;
}
