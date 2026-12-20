/** 关联树与待办直属树只读快照查询（单次 WITH RECURSIVE 批量构建）。 */
import type {
  MemoryBranch,
  MemoryTreeLink,
  MemoryTreeRowItem,
  MemoryTreeSnapshot,
  RelationRole,
} from '../../core/model';
import { hasDirectedRelations, relatedRoleForOtherEnd } from '../../sync/op-reducers';
import type { Repository } from '../database';

const notHold = <T extends string>(alias: T) =>
  `NOT EXISTS(SELECT 1 FROM node_tags ht WHERE ht.node_id=${alias}.id AND ht.tag='hold')` as const;

const currentCard = `SELECT id,title,kind FROM nodes n
      WHERE n.id=? AND n.deleted_at IS NULL AND n.kind<>'folder' AND ${notHold('n')}` as const;

const legacyChildren = `
      WITH RECURSIVE up(id,depth) AS (
        SELECT ?,0
        UNION
        SELECT r.parent_id,u.depth+1 FROM card_relations r
        JOIN up u ON r.child_id=u.id
        JOIN nodes p ON p.id=r.parent_id AND p.deleted_at IS NULL AND p.kind<>'folder' AND ${notHold('p')}
        WHERE r.kind='memory' AND u.depth<32
      ), down(id) AS (
        SELECT id FROM up
        UNION
        SELECT r.child_id FROM card_relations r
        JOIN down d ON r.parent_id=d.id
        JOIN nodes c ON c.id=r.child_id AND c.deleted_at IS NULL AND c.kind<>'folder' AND ${notHold('c')}
        WHERE r.kind='memory'
      )
      SELECT r.parent_id AS parentId,p.title AS parentTitle,p.kind AS parentKind,
        r.child_id AS childId,c.title AS childTitle,c.kind AS childKind
      FROM card_relations r
      JOIN down d ON d.id=r.parent_id
      JOIN nodes p ON p.id=r.parent_id AND p.deleted_at IS NULL AND p.kind<>'folder' AND ${notHold('p')}
      JOIN nodes c ON c.id=r.child_id AND c.deleted_at IS NULL AND c.kind<>'folder' AND ${notHold('c')}
      WHERE r.kind='memory'
      ORDER BY c.title COLLATE NOCASE,c.id
    ` as const;

// 取上次解除之后第一次建立的时间，重新定位高亮不改变关系顺序。
function relationStart(scope: 'relation' | 'prerequisite', a: string, b: string) {
  const match = (alias: string) => `${alias}.scope='${scope}' AND ${alias}.a_id=${a} AND ${alias}.b_id=${b}`;
  const related = (alias: string) =>
    scope === 'relation' ? ` AND json_extract(${alias}.payload,'$.kind')='related'` : '';
  const ended =
    scope === 'relation' ? "stop.state='off'" : "(stop.state='off' OR json_extract(stop.payload,'$.mode')='ignore')";
  return `(SELECT MIN(start.updated_at) FROM memory_events start
    WHERE ${match('start')} AND start.state='on'${related('start')}
      AND start.updated_at>COALESCE((SELECT MAX(stop.updated_at) FROM memory_events stop
        WHERE ${match('stop')} AND ${ended}${related('stop')}
      ),-1))`;
}

const relatedCards = `
      SELECT other.id,other.title,other.kind,r.parent_id AS firstId,r.related_role AS canonicalRole,
        ${relationStart('relation', 'r.parent_id', 'r.child_id')} AS relationTime FROM card_relations r
      JOIN nodes other ON other.id=CASE WHEN r.parent_id=? THEN r.child_id ELSE r.parent_id END
      WHERE r.kind='related' AND (r.parent_id=? OR r.child_id=?)
        AND other.deleted_at IS NULL AND other.kind<>'folder' AND ${notHold('other')}
      ORDER BY other.title COLLATE NOCASE,other.id` as const;

const requiredCards = `
      SELECT n.id,n.title,n.kind,o.dependent_id=? AS requires,
        ${relationStart('prerequisite', 'o.dependent_id', 'o.prerequisite_id')} AS relationTime
      FROM card_dependency_overrides o
      JOIN nodes n ON n.id=CASE WHEN o.dependent_id=? THEN o.prerequisite_id ELSE o.dependent_id END
      WHERE o.mode='require' AND (o.dependent_id=? OR o.prerequisite_id=?)
        AND n.deleted_at IS NULL AND n.kind<>'folder' AND ${notHold('n')}
      ORDER BY n.title COLLATE NOCASE,n.id` as const;

const siblingsSql = `
      SELECT n.id,n.title,n.kind FROM card_relations r
      JOIN nodes n ON n.id=CASE WHEN r.parent_id=? THEN r.child_id ELSE r.parent_id END
      WHERE r.kind='sibling' AND (r.parent_id=? OR r.child_id=?)
        AND n.deleted_at IS NULL AND n.kind<>'folder' AND ${notHold('n')}
      ORDER BY n.title COLLATE NOCASE,n.id` as const;

const extraChildren = `
        SELECT r.parent_id AS parentId,n.id,n.title,n.kind
        FROM card_relations r JOIN nodes n ON n.id=r.child_id
        WHERE r.kind='memory' AND r.parent_id IN(SELECT value FROM json_each(?))
          AND n.deleted_at IS NULL AND n.kind<>'folder' AND ${notHold('n')}
        ORDER BY n.title COLLATE NOCASE,n.id
      ` as const;

const directoryCards = `
      WITH RECURSIVE descendants(id,title,kind,parentId,depth,visible,createdAt) AS (
        SELECT n.id,n.title,n.kind,n.parent_id,1,${notHold('n')},n.created_at
        FROM nodes n WHERE n.parent_id=? AND n.deleted_at IS NULL AND n.kind<>'folder'
        UNION ALL
        SELECT n.id,n.title,n.kind,CASE WHEN d.visible THEN d.id ELSE d.parentId END,d.depth+d.visible,${notHold('n')},n.created_at
        FROM descendants d JOIN nodes n ON n.parent_id=d.id
        WHERE n.deleted_at IS NULL AND n.kind<>'folder'
      )
      SELECT id,title,kind,parentId,depth,'child' AS role,createdAt FROM descendants WHERE visible
      UNION ALL
      SELECT n.id,n.title,n.kind,NULL,0,'sibling',n.created_at FROM nodes n JOIN nodes c ON c.id=?
      WHERE ? AND n.parent_id=c.parent_id AND n.id<>c.id AND n.deleted_at IS NULL AND n.kind<>'folder' AND ${notHold('n')}
      ORDER BY depth,title COLLATE NOCASE,id
    ` as const;

type Read = ReturnType<Repository['query']>;
type DirectoryReader = Pick<Repository, 'path'> & {
  readonly directory: Pick<Repository['directory'], 'listActiveCardHoldState'>;
  query(sql: typeof directoryCards): Pick<Read, 'all'>;
};
type TreeReader = DirectoryReader &
  Parameters<typeof hasDirectedRelations>[0] & {
    query(sql: typeof currentCard): Pick<Read, 'get'>;
    query(
      sql:
        | typeof legacyChildren
        | typeof relatedCards
        | typeof requiredCards
        | typeof siblingsSql
        | typeof extraChildren,
    ): Pick<Read, 'all'>;
  };

export function buildRelationTree(repository: TreeReader, id: string, branch?: MemoryBranch): MemoryTreeSnapshot {
  const current = repository.query(currentCard).get(id) as
    | { id: string; title: string; kind: MemoryTreeLink['kind'] }
    | undefined;
  if (!current) return { roots: [], cards: [], rows: [], prerequisites: [] };
  if (branch === 'memory') return buildDirectoryTree(repository, current);
  const asciiFold = (value: string) => value.replace(/[A-Z]/g, ch => ch.toLowerCase());
  const compareLinks = (a: MemoryTreeLink, b: MemoryTreeLink) => {
    const fa = asciiFold(a.title),
      fb = asciiFold(b.title);
    if (fa !== fb) return fa < fb ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  };
  const legacyEdges = !branch && !hasDirectedRelations(repository);
  const edgeRows = !legacyEdges
    ? []
    : (repository.query(legacyChildren).all(id) as Array<{
        parentId: string;
        parentTitle: string;
        parentKind: MemoryTreeLink['kind'];
        childId: string;
        childTitle: string;
        childKind: MemoryTreeLink['kind'];
      }>);
  const parentsMap = new Map<string, MemoryTreeLink[]>();
  const childrenMap = new Map<string, MemoryTreeLink[]>();
  const loadedChildren = new Set<string>([id]);
  for (const row of edgeRows) {
    loadedChildren.add(row.parentId);
    loadedChildren.add(row.childId);
    const childLink: MemoryTreeLink = { id: row.childId, title: row.childTitle, kind: row.childKind };
    const children = childrenMap.get(row.parentId) ?? [];
    children.push(childLink);
    childrenMap.set(row.parentId, children);
    const parentLink: MemoryTreeLink = { id: row.parentId, title: row.parentTitle, kind: row.parentKind };
    const parents = parentsMap.get(row.childId) ?? [];
    parents.push(parentLink);
    parentsMap.set(row.childId, parents);
  }
  for (const parents of parentsMap.values()) parents.sort(compareLinks);
  const parentsOf = (cardId: string) => parentsMap.get(cardId) ?? [];
  const childrenOf = (cardId: string) => childrenMap.get(cardId) ?? [];
  const relatedRows =
    branch && branch !== 'related'
      ? []
      : (repository.query(relatedCards).all(id, id, id) as Array<
          MemoryTreeLink & { relationTime: number | null; firstId: string; canonicalRole: RelationRole | null }
        >);
  const related = relatedRows.map(({ firstId, canonicalRole, ...card }) => ({
    firstId,
    ...card,
    relatedRole: canonicalRole ? (firstId === id ? canonicalRole : relatedRoleForOtherEnd(canonicalRole)) : undefined,
  }));
  const dependencies =
    branch && branch !== 'prerequisite'
      ? []
      : (repository.query(requiredCards).all(id, id, id, id) as Array<
          MemoryTreeLink & { relationTime: number | null; requires: number }
        >);
  if (branch === 'related' || branch === 'prerequisite') {
    const links: MemoryTreeRowItem[] =
      branch === 'related'
        ? related.map(({ firstId, relatedRole, ...card }) => {
            const parentId = firstId,
              childId = id === firstId ? card.id : id;
            return {
              ...card,
              relatedRole,
              key: (parentId > childId ? 'related:reverse:' : 'related:') + card.id,
              role: relatedRole ?? 'related',
              depth: 0,
              arrow: true,
              relation: { parentId, childId, kind: 'related' },
            };
          })
        : dependencies.map(({ requires, ...card }) => {
            const role = requires ? 'child' : 'parent';
            return {
              ...card,
              key: 'prerequisite:' + role + ':' + card.id,
              role,
              depth: 0,
              arrow: false,
              relation: null,
              prerequisiteRole: role,
              prerequisiteDirection: requires ? 'requires' : 'requiredBy',
            };
          });
    const children = links.filter(row => row.role === 'child').map(row => ({ ...row, depth: 1 }));
    const rows: MemoryTreeRowItem[] = [
      ...links.filter(row => row.role === 'parent'),
      { ...current, key: 'current:' + id, role: 'current', depth: 0, arrow: false, relation: null },
      ...children,
      ...links.filter(row => row.role !== 'parent' && row.role !== 'child'),
    ];
    const rowChildren = (cardId: string) => (cardId === id ? children.map(row => row.id) : []);
    const cards = rows.map(({ id: cardId, title, kind }) => ({
      id: cardId,
      title,
      kind,
      onPath: cardId === id,
      children: rowChildren(cardId),
      memoryChildren: [],
      related: cardId === id ? related.map(({ id, title, kind }) => ({ id, title, kind })) : [],
    }));
    return { roots: [id], cards, rows, prerequisites: dependencies.filter(card => card.requires).map(card => card.id) };
  }
  const directParents = parentsOf(id),
    directChildren = childrenOf(id);
  const parentIds = new Set(directParents.map(card => card.id));
  const childIds = new Set(directChildren.map(card => card.id));
  const sharedParents = directParents.flatMap(parent => childrenOf(parent.id));
  const explicitSiblings = repository.query(siblingsSql).all(id, id, id) as MemoryTreeLink[];
  const siblings = [...sharedParents, ...explicitSiblings].filter(
    card => card.id !== id && !parentIds.has(card.id) && !childIds.has(card.id),
  );
  const siblingIds = new Set(siblings.map(card => card.id));
  const dependencyById = new Map(dependencies.map(card => [card.id, card]));

  let root: MemoryTreeLink = { id: current.id, title: current.title, kind: current.kind };
  const seenUp = new Set([current.id]);

  const focusPath = new Set([current.id]);
  for (let depth = 0; depth < 32; depth++) {
    const parent = parentsOf(root.id)[0];
    if (!parent || seenUp.has(parent.id)) break;
    seenUp.add(parent.id);
    root = parent;
    focusPath.add(parent.id);
  }
  const relatedIds = new Set(related.map(row => row.id));
  const rows: MemoryTreeRowItem[] = [];
  const addRow = (
    card: MemoryTreeLink,
    key: string,
    depth: number,
    role: MemoryTreeRowItem['role'],
    parentId?: string,
  ) => {
    const dependency = dependencyById.get(card.id);
    const prerequisiteDirection = dependency ? (dependency.requires ? 'requires' : 'requiredBy') : undefined;
    const prerequisiteRole = dependency ? (dependency.requires ? 'child' : 'parent') : undefined;
    const [a, b] = [id, card.id].sort();
    rows.push({
      key,
      id: card.id,
      title: card.title,
      kind: card.kind,
      role,
      depth,
      parentId,
      prerequisiteRole,
      prerequisiteDirection,
      arrow: relatedIds.has(card.id),
      relation: relatedIds.has(card.id) ? { parentId: a, childId: b, kind: 'related' } : null,
    });
  };

  const seenCards = new Set<string>();

  const walk = (
    card: MemoryTreeLink,
    path: string,
    depth: number,
    restricted: boolean,
    parentId?: string,
    descendant = false,
  ) => {
    const key = path + '/' + card.id;
    if (seenCards.has(card.id)) return;
    seenCards.add(card.id);
    const role =
      card.id === id
        ? 'current'
        : parentIds.has(card.id) || focusPath.has(card.id)
          ? 'parent'
          : childIds.has(card.id) || descendant
            ? 'child'
            : siblingIds.has(card.id)
              ? 'sibling'
              : 'branch';
    addRow(card, card.id === id ? 'current:' + id : key, depth, role, parentId);
    const next = card.id === current.id ? false : restricted || (relatedIds.has(card.id) && card.id !== current.id);
    for (const child of childrenOf(card.id)) {
      if (next && !focusPath.has(child.id)) {
        if (siblingIds.has(child.id) && !seenCards.has(child.id)) {
          addRow(child, key + '/' + child.id, depth + 1, 'sibling', card.id);
          seenCards.add(child.id);
        }
        continue;
      }
      walk(child, key, depth + 1, next, card.id, descendant || card.id === id);
    }
  };
  walk(root, '', 0, false);
  const focusIndex = rows.findIndex(row => row.id === id);
  const focusDepth = rows[focusIndex]?.depth ?? 0;
  const addMissing = (targets: MemoryTreeLink[], role: MemoryTreeRowItem['role'], depth: number, insertAt?: number) => {
    for (const target of targets) {
      if (seenCards.has(target.id)) continue;
      addRow(target, role + ':' + target.id, depth, role);
      seenCards.add(target.id);
      if (insertAt !== undefined) rows.splice(insertAt++, 0, rows.pop()!);
    }
  };
  addMissing(
    [
      ...directParents,
      ...dependencies.filter(card => card.requires && !childIds.has(card.id) && !siblingIds.has(card.id)),
    ],
    'parent',
    0,
    0,
  );
  let childEnd = rows.findIndex(row => row.id === id) + 1;
  while (childEnd < rows.length && rows[childEnd].depth > focusDepth) childEnd++;
  addMissing(
    [
      ...directChildren,
      ...dependencies.filter(card => !card.requires && !parentIds.has(card.id) && !siblingIds.has(card.id)),
    ],
    'child',
    focusDepth + 1,
    childEnd,
  );
  addMissing(siblings, 'sibling', focusDepth);
  addMissing(related, 'related', focusDepth);
  const extraIds = [...new Set(rows.map(row => row.id).filter(cardId => !loadedChildren.has(cardId)))];
  if (legacyEdges && extraIds.length) {
    const extraRows = repository.query(extraChildren).all(JSON.stringify(extraIds)) as Array<
      MemoryTreeLink & { parentId: string }
    >;
    for (const { parentId, ...child } of extraRows) {
      const list = childrenMap.get(parentId) ?? [];
      list.push(child);
      childrenMap.set(parentId, list);
    }
  }
  const cards = rows.map(row => {
    const children = childrenOf(row.id).map(child => child.id);
    return {
      id: row.id,
      title: row.title,
      kind: row.kind,
      onPath: row.id === id,
      children,
      memoryChildren: children,
      related: row.id === id ? related.map(({ id, title, kind }) => ({ id, title, kind })) : [],
    };
  });
  return {
    roots: [root.id],
    cards,
    rows,
    prerequisites: dependencies.filter(card => card.requires).map(card => card.id),
  };
}

function buildDirectoryTree(repository: DirectoryReader, current: MemoryTreeLink): MemoryTreeSnapshot {
  const id = current.id;
  const rawAncestors = repository.path(id).filter(node => node.kind !== 'folder' && node.id !== id);
  const ancestorHold = repository.directory.listActiveCardHoldState(rawAncestors.map(node => node.id)).holdIds;
  const ancestors = rawAncestors.filter(node => !ancestorHold.has(node.id));
  const relatives = repository.query(directoryCards).all(id, id, Number(ancestors.length > 0)) as Array<
    MemoryTreeLink & { createdAt: string; parentId: string | null; depth: number; role: 'child' | 'sibling' }
  >;
  const row = (
    card: MemoryTreeLink & { createdAt?: string },
    role: MemoryTreeRowItem['role'],
    depth: number,
    parentId?: string,
  ): MemoryTreeRowItem => ({
    id: card.id,
    title: card.title,
    kind: card.kind,
    key: role + ':' + card.id,
    relationTime: card.createdAt ? Date.parse(card.createdAt) : null,
    role,
    depth,
    parentId,
    arrow: false,
    relation: null,
  });
  const rows = [
    ...ancestors.map((card, index) => row(card as MemoryTreeLink, 'parent', index, ancestors[index - 1]?.id)),
    row(current, 'current', 0),
    ...relatives.map(card =>
      row(card, card.role, card.depth, card.parentId === id ? undefined : (card.parentId ?? undefined)),
    ),
  ];
  const children = new Map<string, string[]>();
  for (const card of relatives) {
    if (!card.parentId) continue;
    const list = children.get(card.parentId) ?? [];
    list.push(card.id);
    children.set(card.parentId, list);
  }
  const cards = rows.map(card => ({
    id: card.id,
    title: card.title,
    kind: card.kind,
    onPath: card.id === id,
    children: children.get(card.id) ?? [],
    memoryChildren: [],
    related: [],
  }));
  return { roots: [ancestors[0]?.id ?? id], cards, rows, prerequisites: [] };
}
