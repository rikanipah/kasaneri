/** 查询体系区提取卡片的全局或局部关系图谱（体系嵌套、直属、关联、记忆父子）。 */
import type { Repository } from './database';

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
  kind: 'nested' | 'related' | 'memory';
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
const KIND_MEMORY = 2;
const KIND_NAMES: Array<GraphEdge['kind']> = ['nested', 'related', 'memory'];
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
  repository: Repository,
  centerId: string,
  depth: number,
  folders: Array<{ id: string; parentId: string | null; title: string }>,
): GraphPayload | null {
  const readNode = repository.query(`
    SELECT n.id, n.title, n.parent_id AS todoParentId,
           s.folder_id AS folderId, s.parent_card_id AS sysParentId
    FROM nodes n
    JOIN system_cards s ON s.node_id = n.id
    WHERE n.id = ? AND n.deleted_at IS NULL AND n.kind = 'material'
  `);
  const center = readNode.get(centerId) as
    | {
        id: string;
        title: string;
        todoParentId: string | null;
        folderId: string | null;
        sysParentId: string | null;
      }
    | undefined;
  if (!center) return null;

  const visited = new Map<
    string,
    {
      id: string;
      title: string;
      todoParentId: string | null;
      folderId: string | null;
      sysParentId: string | null;
    }
  >([[String(center.id), center]]);
  let frontier = [String(center.id)];

  const qSysChildren = repository.query(`
    SELECT sc.node_id AS id FROM system_cards sc JOIN nodes n ON n.id = sc.node_id
    WHERE sc.parent_card_id = ? AND n.deleted_at IS NULL AND n.kind = 'material'
  `);
  const qTodoChildren = repository.query(`
    SELECT n.id FROM nodes n JOIN system_cards sc ON sc.node_id = n.id
    WHERE n.parent_id = ? AND sc.parent_card_id IS NULL AND n.deleted_at IS NULL AND n.kind = 'material'
  `);
  const qRelOut = repository.query(`SELECT child_id AS id FROM card_relations WHERE parent_id = ?`);
  const qRelIn = repository.query(`SELECT parent_id AS id FROM card_relations WHERE child_id = ?`);

  for (let step = 0; step < depth && frontier.length; step++) {
    const next: string[] = [];
    const addCandidate = (candId: string | null | undefined) => {
      if (!candId || visited.has(candId)) return;
      const row = readNode.get(candId) as typeof center;
      if (!row) return;
      visited.set(candId, row);
      next.push(candId);
    };
    for (const cur of frontier) {
      const info = visited.get(cur)!;
      addCandidate(info.sysParentId ? String(info.sysParentId) : info.todoParentId ? String(info.todoParentId) : null);
      for (const r of qSysChildren.all(cur) as Array<{ id: string }>) addCandidate(String(r.id));
      for (const r of qTodoChildren.all(cur) as Array<{ id: string }>) addCandidate(String(r.id));
      for (const r of qRelOut.all(cur) as Array<{ id: string }>) addCandidate(String(r.id));
      for (const r of qRelIn.all(cur) as Array<{ id: string }>) addCandidate(String(r.id));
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
    const parentId = row.sysParentId ? String(row.sysParentId) : row.todoParentId ? String(row.todoParentId) : null;
    if (parentId) pushEdge(parentId, id, 'nested');
  }
  const idsJson = JSON.stringify([...visited.keys()]);
  for (const row of repository
    .query(`
    SELECT parent_id AS parentId, child_id AS childId, kind FROM card_relations
    WHERE parent_id IN (SELECT value FROM json_each(?))
      AND child_id IN (SELECT value FROM json_each(?))
  `)
    .iterate(idsJson, idsJson) as Iterable<{ parentId: string; childId: string; kind: string }>) {
    pushEdge(String(row.parentId), String(row.childId), row.kind === 'memory' ? 'memory' : 'related');
  }
  return { nodes: [...nodeMap.values()], edges, folders, centerId };
}

export function queryGraphData(repository: Repository, input?: GraphQuery): GraphPayload {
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

  if (scope === 'local' && centerId) {
    const local = queryLocalNeighborhood(repository, centerId, depth, folders);
    if (local) return local;
  }

  const allowedFolders = folderId && scope === 'global' ? collectFolderSubtree(folders, folderId) : null;

  const nodes: GraphNode[] = [];
  const nodeRowids: number[] = [];
  const rawNestedRowPairs: Array<[number, number]> = [];
  let maxRowid = 0;
  let resolvedCenter: string | null = null;

  for (const row of repository
    .query(`
    SELECT n.rowid AS rowid, n.id, n.title,
           s.folder_id AS folderId,
           pn.rowid AS parentRowid
    FROM nodes n
    JOIN system_cards s ON s.node_id = n.id
    LEFT JOIN nodes pn ON pn.id = COALESCE(s.parent_card_id, n.parent_id)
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
    if (rid > maxRowid) maxRowid = rid;
    nodeRowids.push(rid);
    if (centerId && id === centerId) resolvedCenter = id;
    nodes.push({ id, title: String(row.title || ''), folderId: fId, degree: 0 });
    if (row.parentRowid !== null && row.parentRowid !== undefined) {
      rawNestedRowPairs.push([Number(row.parentRowid), idx]);
    }
  }

  const n = nodes.length;
  const useDenseRowid = maxRowid > 0 && maxRowid <= Math.max(n * 4, 16_777_216);
  const rowidToIndex = useDenseRowid ? new Int32Array(maxRowid + 1).fill(-1) : null;
  const sparseRowidToIndex = useDenseRowid ? null : new Map<number, number>();
  if (rowidToIndex) {
    for (let i = 0; i < n; i++) rowidToIndex[nodeRowids[i]] = i;
  } else {
    for (let i = 0; i < n; i++) sparseRowidToIndex!.set(nodeRowids[i], i);
  }
  const lookupRowid = (rid: number): number => {
    if (rowidToIndex) return rid >= 0 && rid <= maxRowid ? rowidToIndex[rid] : -1;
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

  let siblingPairs: Set<number> | null = null;
  const pushRelation = (u: number, v: number, k: number) => {
    if (k === 2) {
      pushPacked(u, v, KIND_MEMORY);
    } else {
      if (k === 3) {
        if (!siblingPairs) siblingPairs = new Set<number>();
        const a = u < v ? u : v,
          b = u < v ? v : u;
        const key = a * n + b;
        if (siblingPairs.has(key)) return;
        siblingPairs.add(key);
      } else if (siblingPairs) {
        const a = u < v ? u : v,
          b = u < v ? v : u;
        if (siblingPairs.has(a * n + b)) return;
      }
      pushPacked(u, v, KIND_RELATED);
    }
  };

  if (n <= 400_000) {
    const idToIndex = new Map<string, number>();
    for (let i = 0; i < n; i++) idToIndex.set(nodes[i].id, i);
    for (const row of repository
      .query(`
      SELECT parent_id AS p, child_id AS c,
             CASE WHEN kind='memory' THEN 2 WHEN kind='sibling' THEN 3 ELSE 1 END AS k
      FROM card_relations
    `)
      .iterate() as Iterable<{ p: string; c: string; k: number }>) {
      const u = idToIndex.get(String(row.p));
      if (u === undefined) continue;
      const v = idToIndex.get(String(row.c));
      if (v === undefined || u === v) continue;
      pushRelation(u, v, Number(row.k));
    }
  } else {
    for (const row of repository
      .query(`
      SELECT sn.rowid AS uRow, tn.rowid AS vRow,
             CASE WHEN r.kind='memory' THEN 2 WHEN r.kind='sibling' THEN 3 ELSE 1 END AS k
      FROM card_relations r
      JOIN nodes sn ON sn.id = r.parent_id
      JOIN nodes tn ON tn.id = r.child_id
    `)
      .iterate() as Iterable<{ uRow: number; vRow: number; k: number }>) {
      const u = lookupRowid(Number(row.uRow));
      if (u < 0) continue;
      const v = lookupRowid(Number(row.vRow));
      if (v < 0 || u === v) continue;
      pushRelation(u, v, Number(row.k));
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
