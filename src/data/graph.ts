/** 查询体系区提取卡片的全局或局部关系图谱（体系嵌套与手动关联）。 */
import type { Repository } from './database';

export type GraphReader = {
  readonly query: (
    sql:
      | `SELECT ${string}`
      | `
    SELECT ${string}`
      | `
      SELECT ${string}`,
  ) => Pick<ReturnType<Repository['query']>, 'get' | 'all' | 'iterate'>;
};

export interface GraphQuery {
  scope?: 'global' | 'local';
  centerId?: string | null;
  depth?: number;
  folderId?: string | null;
  packed?: boolean;
}

export interface GraphNode {
  id: string;
  title: string;
  folderId: string | null;
  degree: number;
}

export interface GraphEdge {
  source: string;
  target: string;
  kind: 'nested' | 'related';
}

export interface PackedGraphEdges {
  src: Uint32Array;
  dst: Uint32Array;
  kind: Uint8Array;
}

export interface GraphPayload {
  nodes: GraphNode[];
  edges: GraphEdge[];
  packedEdges?: PackedGraphEdges;
  folders: Array<{ id: string; parentId: string | null; title: string }>;
  centerId: string | null;
}

const KIND_NESTED = 0;
const KIND_RELATED = 1;
const KIND_NAMES: Array<GraphEdge['kind']> = ['nested', 'related'];
const PACKED_THRESHOLD = 50_000;

function collectFolderSubtree(folders: Array<{ id: string; parentId: string | null }>, rootId: string): Set<string> {
  const children = new Map<string, string[]>();
  for (const f of folders) {
    if (!f.parentId) continue;
    let list = children.get(f.parentId);
    if (!list) {
      list = [];
      children.set(f.parentId, list);
    }
    list.push(f.id);
  }
  const result = new Set<string>([rootId]);
  const stack = [rootId];
  while (stack.length) {
    const cur = stack.pop()!;
    for (const ch of children.get(cur) ?? []) {
      if (!result.has(ch)) {
        result.add(ch);
        stack.push(ch);
      }
    }
  }
  return result;
}

function queryLocalNeighborhood(
  repository: GraphReader,
  centerId: string,
  depth: number,
  folders: Array<{ id: string; parentId: string | null; title: string }>,
): GraphPayload | null {
  type LocalNode = Pick<GraphNode, 'id' | 'title' | 'folderId'> & { sysParentId: string | null };
  const readNodes = repository.query(`
    SELECT n.id, n.title, s.folder_id AS folderId, s.parent_card_id AS sysParentId
    FROM json_each(?) f CROSS JOIN nodes n ON n.id = f.value
    CROSS JOIN system_cards s ON s.node_id = n.id
    WHERE n.deleted_at IS NULL AND n.kind = 'material'
    ORDER BY f.key
  `);
  const center = readNodes.get(JSON.stringify([centerId])) as LocalNode | undefined;
  if (!center) return null;

  const visited = new Map([[center.id, center]]);
  let frontier = [center.id];
  // 分批按索引展开。每个起点仍依次检查体系父卡、体系子卡、出向关联、入向关联。
  const children = repository.query(`
    SELECT f.key AS pos, sc.node_id AS id FROM json_each(?) f
    CROSS JOIN system_cards sc ON sc.parent_card_id = f.value
  `);
  // 多张体系子卡的旧遍历顺序取决于 JOIN 计划，可能由 nodes 索引决定，不能用 system_cards.rowid 代替。
  const orderedChildren = repository.query(`
    SELECT sc.node_id AS id FROM system_cards sc JOIN nodes n ON n.id = sc.node_id
    WHERE sc.parent_card_id = ? AND n.deleted_at IS NULL AND n.kind = 'material'
  `);
  const neighbors = [
    repository.query(`
      SELECT f.key AS pos, r.child_id AS id FROM json_each(?) f
      CROSS JOIN card_relations r ON r.parent_id = f.value
      WHERE r.kind IN ('related','sibling') ORDER BY f.key, r.child_id, r.kind
    `),
    repository.query(`
      SELECT f.key AS pos, r.parent_id AS id FROM json_each(?) f
      CROSS JOIN card_relations r ON r.child_id = f.value
      WHERE r.kind IN ('related','sibling') ORDER BY f.key, r.kind, r.parent_id
    `),
  ];
  const batch = 256;
  for (let step = 0; step < depth && frontier.length; step++) {
    const next: string[] = [];
    for (let start = 0; start < frontier.length; start += batch) {
      const ids = frontier.slice(start, start + batch);
      const json = JSON.stringify(ids);
      const groups = ids.map(id => [visited.get(id)!.sysParentId]);
      for (const row of children.iterate(json) as Iterable<{ pos: number; id: string }>) {
        if (!visited.has(row.id)) groups[row.pos].push(row.id);
      }
      for (const [pos, group] of groups.entries()) {
        if (group.length <= 2) continue;
        group.length = 1;
        for (const row of orderedChildren.iterate(ids[pos]) as Iterable<{ id: string }>) {
          if (!visited.has(row.id)) group.push(row.id);
        }
      }
      for (const query of neighbors) {
        for (const row of query.iterate(json) as Iterable<{ pos: number; id: string }>) {
          if (!visited.has(row.id)) groups[row.pos].push(row.id);
        }
      }
      const pending = new Set<string>();
      const flush = () => {
        for (const row of readNodes.iterate(JSON.stringify([...pending])) as Iterable<LocalNode>) {
          visited.set(row.id, row);
          next.push(row.id);
        }
        pending.clear();
      };
      for (const group of groups) {
        for (const id of group) {
          if (id && !visited.has(id)) pending.add(id);
          if (pending.size === batch) flush();
        }
      }
      if (pending.size) flush();
    }
    frontier = next;
  }

  const nodeMap = new Map<string, GraphNode>();
  for (const [id, row] of visited) {
    nodeMap.set(id, {
      id,
      title: String(row.title || ''),
      folderId: row.folderId ? String(row.folderId) : null,
      degree: 0,
    });
  }
  const edges: GraphEdge[] = [];
  const edgeSeen = new Set<string>();
  const pushEdge = (source: string, target: string, kind: GraphEdge['kind']) => {
    if (source === target || !nodeMap.has(source) || !nodeMap.has(target)) return;
    const key =
      kind === 'related'
        ? source < target
          ? `${source}|${target}|r`
          : `${target}|${source}|r`
        : `${source}|${target}|${kind}`;
    if (edgeSeen.has(key)) return;
    edgeSeen.add(key);
    edges.push({ source, target, kind });
    nodeMap.get(source)!.degree += 1;
    nodeMap.get(target)!.degree += 1;
  };
  for (const [id, row] of visited) {
    const parentId = row.sysParentId;
    if (parentId) pushEdge(parentId, id, 'nested');
  }
  const idsJson = JSON.stringify([...visited.keys()]);
  // 统计信息会改变旧查询的遍历方向，进而改变双向边去重时留下的第一条。已分析库和小图保留原查询。
  const useIncomingIndex =
    visited.size > 64 && !repository.query("SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'").get();
  // 一元 + 禁止 SQLite 对父卡键做组合索引探测，只按入边查找并用父卡集合过滤。
  const relations = useIncomingIndex
    ? repository.query(`
    SELECT parent_id AS parentId, child_id AS childId FROM card_relations
    WHERE kind IN ('related','sibling') AND +parent_id IN (SELECT value FROM json_each(?))
      AND child_id IN (SELECT value FROM json_each(?))
    ORDER BY child_id, kind, parent_id
  `)
    : repository.query(`
    SELECT parent_id AS parentId, child_id AS childId FROM card_relations
    WHERE kind IN ('related','sibling') AND parent_id IN (SELECT value FROM json_each(?))
      AND child_id IN (SELECT value FROM json_each(?))
  `);
  for (const row of relations.iterate(idsJson, idsJson) as Iterable<{ parentId: string; childId: string }>) {
    pushEdge(String(row.parentId), String(row.childId), 'related');
  }
  return { nodes: [...nodeMap.values()], edges, folders, centerId };
}

export function queryGraphData(repository: GraphReader, input?: GraphQuery): GraphPayload {
  const scope = input?.scope === 'local' ? 'local' : 'global';
  const centerId = typeof input?.centerId === 'string' && input.centerId.trim() ? input.centerId.trim() : null;
  const depth = Math.max(1, Math.min(3, Math.floor(Number(input?.depth) || 2)));
  const folderId = typeof input?.folderId === 'string' && input.folderId.trim() ? input.folderId.trim() : null;

  const folders = (
    repository
      .query(
        `SELECT id, parent_id AS parentId, title FROM system_folders WHERE deleted_at IS NULL ORDER BY position, id`,
      )
      .all() as Array<{ id: string; parentId: string | null; title: string }>
  ).map(row => ({
    id: String(row.id),
    parentId: row.parentId ? String(row.parentId) : null,
    title: String(row.title || ''),
  }));

  if (scope === 'local') {
    if (centerId) {
      const local = queryLocalNeighborhood(repository, centerId, depth, folders);
      if (local) return local;
    }
    const first = repository
      .query(
        "SELECT n.id FROM nodes n JOIN system_cards s ON s.node_id=n.id WHERE n.deleted_at IS NULL AND n.kind='material' LIMIT 1",
      )
      .get();
    const local = first && queryLocalNeighborhood(repository, String(first.id), depth, folders);
    return local ?? { nodes: [], edges: [], folders, centerId: null };
  }

  const allowedFolders = folderId ? collectFolderSubtree(folders, folderId) : null;

  const nodes: GraphNode[] = [];
  const nodeRowids: number[] = [];
  const rawNestedRowPairs: Array<[number, number]> = [];
  let minRowid = Infinity;
  let maxRowid = -Infinity;
  let resolvedCenter: string | null = null;

  for (const row of repository
    .query(`
    SELECT n.rowid AS rowid, n.id, n.title,
           s.folder_id AS folderId,
           pn.rowid AS parentRowid
    FROM nodes n
    JOIN system_cards s ON s.node_id = n.id
    LEFT JOIN nodes pn ON pn.id = s.parent_card_id
    WHERE n.deleted_at IS NULL AND n.kind = 'material'
  `)
    .iterate() as Iterable<{
    rowid: number;
    id: string;
    title: string;
    folderId: string | null;
    parentRowid: number | null;
  }>) {
    const fId = row.folderId ? String(row.folderId) : null;
    if (allowedFolders && (!fId || !allowedFolders.has(fId))) continue;
    const id = String(row.id);
    const idx = nodes.length;
    const rid = Number(row.rowid);
    if (rid < minRowid) minRowid = rid;
    if (rid > maxRowid) maxRowid = rid;
    nodeRowids.push(rid);
    if (centerId && id === centerId) resolvedCenter = id;
    nodes.push({ id, title: String(row.title || ''), folderId: fId, degree: 0 });
    if (row.parentRowid !== null && row.parentRowid !== undefined) {
      rawNestedRowPairs.push([Number(row.parentRowid), idx]);
    }
  }

  const n = nodes.length;
  // 以实际选中的最小行号为原点，兼容负行号。跨度过大时用映射，避免小子树按全库行号分配。
  const span = maxRowid - minRowid + 1;
  const useDenseRowid = n > 0 && span <= n * 4;
  const rowidToIndex = useDenseRowid ? new Int32Array(span).fill(-1) : null;
  const sparseRowidToIndex = useDenseRowid ? null : new Map<number, number>();
  if (rowidToIndex) {
    for (let i = 0; i < n; i++) rowidToIndex[nodeRowids[i] - minRowid] = i;
  } else {
    for (let i = 0; i < n; i++) sparseRowidToIndex!.set(nodeRowids[i], i);
  }
  const lookupRowid = (rid: number): number => {
    if (rowidToIndex) return rid >= minRowid && rid <= maxRowid ? rowidToIndex[rid - minRowid] : -1;
    return sparseRowidToIndex!.get(rid) ?? -1;
  };

  let cap = Math.max(256, rawNestedRowPairs.length * 2);
  let eSrc = new Uint32Array(cap);
  let eDst = new Uint32Array(cap);
  let eKind = new Uint8Array(cap);
  let eLen = 0;

  const growEdges = () => {
    cap *= 2;
    const ns = new Uint32Array(cap);
    ns.set(eSrc);
    eSrc = ns;
    const nd = new Uint32Array(cap);
    nd.set(eDst);
    eDst = nd;
    const nk = new Uint8Array(cap);
    nk.set(eKind);
    eKind = nk;
  };

  const deg = new Int32Array(n);
  const pushPacked = (u: number, v: number, k: number) => {
    if (eLen >= cap) growEdges();
    eSrc[eLen] = u;
    eDst[eLen] = v;
    eKind[eLen] = k;
    eLen++;
    deg[u]++;
    deg[v]++;
  };

  const nestedSeen = new Set<number>();
  for (let i = 0; i < rawNestedRowPairs.length; i++) {
    const u = lookupRowid(rawNestedRowPairs[i][0]);
    const v = rawNestedRowPairs[i][1];
    if (u < 0 || u === v) continue;
    const key = u * n + v;
    if (nestedSeen.has(key)) continue;
    nestedSeen.add(key);
    pushPacked(u, v, KIND_NESTED);
  }

  // 同一对卡片可能同时有同级和定向关联，图谱只绘制一条无向关联线。
  const relatedPairs = new Set<number>();
  const pushRelation = (u: number, v: number) => {
    const key = Math.min(u, v) * n + Math.max(u, v);
    if (relatedPairs.has(key)) return;
    relatedPairs.add(key);
    pushPacked(u, v, KIND_RELATED);
  };

  if (n <= 400_000) {
    const idToIndex = new Map<string, number>();
    for (let i = 0; i < n; i++) idToIndex.set(nodes[i].id, i);
    for (const row of repository
      .query(`
      SELECT parent_id AS p, child_id AS c FROM card_relations WHERE kind IN ('related','sibling')
    `)
      .iterate() as Iterable<{ p: string; c: string }>) {
      const u = idToIndex.get(String(row.p));
      if (u === undefined) continue;
      const v = idToIndex.get(String(row.c));
      if (v === undefined || u === v) continue;
      pushRelation(u, v);
    }
  } else {
    for (const row of repository
      .query(`
      SELECT sn.rowid AS uRow, tn.rowid AS vRow
      FROM card_relations r
      JOIN nodes sn ON sn.id = r.parent_id
      JOIN nodes tn ON tn.id = r.child_id
      WHERE r.kind IN ('related','sibling')
    `)
      .iterate() as Iterable<{ uRow: number; vRow: number }>) {
      const u = lookupRowid(Number(row.uRow));
      if (u < 0) continue;
      const v = lookupRowid(Number(row.vRow));
      if (v < 0 || u === v) continue;
      pushRelation(u, v);
    }
  }

  for (let i = 0; i < n; i++) nodes[i].degree = deg[i];

  const srcOut = eSrc.subarray(0, eLen);
  const dstOut = eDst.subarray(0, eLen);
  const kindOut = eKind.subarray(0, eLen);

  if (input?.packed || eLen > PACKED_THRESHOLD) {
    return {
      nodes,
      edges: [],
      packedEdges: { src: srcOut, dst: dstOut, kind: kindOut },
      folders,
      centerId: resolvedCenter,
    };
  }

  const edges: GraphEdge[] = new Array(eLen);
  for (let i = 0; i < eLen; i++) {
    edges[i] = {
      source: nodes[srcOut[i]].id,
      target: nodes[dstOut[i]].id,
      kind: KIND_NAMES[kindOut[i]],
    };
  }

  return { nodes, edges, folders, centerId: resolvedCenter };
}
