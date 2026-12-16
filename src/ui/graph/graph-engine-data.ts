/** 力导向图谱的数据装载、按文件夹螺旋初始布局与边类型分片构建。 */
import type { GraphPhysicsBuffers } from './graph-physics';
import {
  FOLDER_PALETTE,
  KIND_NESTED,
  KIND_RELATED,
  type EngineEdge,
  type EngineNode,
  type GraphEngineState,
} from './graph-engine-types';

export interface GraphDataHooks {
  recomputeVisibility(): void;
  stepPhysics(): void;
  physicsBuffers(): GraphPhysicsBuffers;
  resetView(): void;
}

export function setGraphEngineData(
  state: GraphEngineState,
  nodes: EngineNode[],
  edges: EngineEdge[],
  centerId: string | null,
  packedEdges: { src: Uint32Array; dst: Uint32Array; kind: Uint8Array } | undefined,
  hooks: GraphDataHooks,
): void {
  state.physics.reset();
  state.nodes = nodes;
  state.idToIndex.clear();
  state.idMapBuilt = !packedEdges || nodes.length <= 100_000;
  state.folderColors.clear();
  state.hoverIndex = -1;
  state.selectedIndex = -1;
  state.dragIndex = -1;
  state.gridDirty = true;

  const n = nodes.length;
  state.x = new Float32Array(n);
  state.y = new Float32Array(n);
  state.vx = new Float32Array(n);
  state.vy = new Float32Array(n);
  state.radius = new Float32Array(n);
  state.visible = new Uint8Array(n);
  state.degOrder = new Int32Array(n);
  state.nodeColorIdx = new Uint8Array(n);
  state.gridNext = new Int32Array(n);

  const folderIndexMap = new Map<string, number>();
  const nodeFolderIdx = new Int32Array(n);
  let folderCount = 0;
  let centerIdx = -1;
  let maxDeg = 0;
  const buildIdMap = state.idMapBuilt;
  for (let i = 0; i < n; i++) {
    const node = nodes[i];
    if (buildIdMap) state.idToIndex.set(node.id, i);
    if (centerId && node.id === centerId) centerIdx = i;
    const fk = node.folderId || '__default__';
    let fIdx = folderIndexMap.get(fk);
    if (fIdx === undefined) {
      fIdx = folderCount++;
      folderIndexMap.set(fk, fIdx);
      state.folderColors.set(fk, FOLDER_PALETTE[fIdx % FOLDER_PALETTE.length]);
    }
    nodeFolderIdx[i] = fIdx;
    state.nodeColorIdx[i] = fIdx % FOLDER_PALETTE.length;
    if (node.degree > maxDeg) maxDeg = node.degree;
  }
  state.centerIndex = centerIdx;

  // O(N + F) counting-bucket grouping by folder for connected & orphan nodes
  const connCounts = new Int32Array(folderCount);
  const orphCounts = new Int32Array(folderCount);
  let connTotal = 0,
    orphTotal = 0;
  for (let i = 0; i < n; i++) {
    if (nodes[i].degree > 0 || i === centerIdx) {
      connCounts[nodeFolderIdx[i]]++;
      connTotal++;
    } else {
      orphCounts[nodeFolderIdx[i]]++;
      orphTotal++;
    }
  }
  const connOffsets = new Int32Array(folderCount);
  const orphOffsets = new Int32Array(folderCount);
  for (let f = 1; f < folderCount; f++) {
    connOffsets[f] = connOffsets[f - 1] + connCounts[f - 1];
    orphOffsets[f] = orphOffsets[f - 1] + orphCounts[f - 1];
  }
  const connectedIdx = new Int32Array(connTotal);
  const orphanIdx = new Int32Array(orphTotal);
  for (let i = 0; i < n; i++) {
    const f = nodeFolderIdx[i];
    if (nodes[i].degree > 0 || i === centerIdx) connectedIdx[connOffsets[f]++] = i;
    else orphanIdx[orphOffsets[f]++] = i;
  }

  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  const innerSpread = Math.max(28, Math.min(46, 520 / Math.sqrt(Math.max(1, connTotal))));
  let maxInnerR = 140;
  for (let rank = 0; rank < connTotal; rank++) {
    const idx = connectedIdx[rank];
    if (idx === centerIdx) {
      state.x[idx] = 0;
      state.y[idx] = 0;
    } else {
      const rad = innerSpread * Math.sqrt(rank + 1);
      if (rad > maxInnerR) maxInnerR = rad;
      const angle = rank * goldenAngle;
      state.x[idx] = Math.cos(angle) * rad;
      state.y[idx] = Math.sin(angle) * rad;
    }
    const d = nodes[idx].degree;
    state.radius[idx] = Math.min(20, 6.5 + Math.sqrt(d) * 2.2) + (idx === centerIdx ? 3 : 0);
  }
  const outerBaseR = connTotal > 0 ? maxInnerR + 110 : 80;
  const outerStep = Math.max(26, 260 / Math.sqrt(Math.max(1, orphTotal)));
  for (let rank = 0; rank < orphTotal; rank++) {
    const idx = orphanIdx[rank];
    const ring = Math.floor(rank / 36);
    const rad = outerBaseR + ring * outerStep * 1.4;
    const angle = (rank / Math.max(1, Math.min(36, orphTotal - ring * 36))) * Math.PI * 2 + ring * 0.35;
    state.x[idx] = Math.cos(angle) * rad;
    state.y[idx] = Math.sin(angle) * rad;
    state.radius[idx] = 6.5;
  }

  // Build compact kind-partitioned edge arrays (CSR adjacency built lazily on focus)
  const rawCount = packedEdges ? packedEdges.src.length : edges.length;
  const tmpSrc = new Int32Array(rawCount);
  const tmpDst = new Int32Array(rawCount);
  const tmpKind = new Uint8Array(rawCount);
  const kindCounts = [0, 0];
  let edgeLen = 0;

  if (packedEdges) {
    const pSrc = packedEdges.src,
      pDst = packedEdges.dst,
      pKind = packedEdges.kind;
    for (let i = 0; i < rawCount; i++) {
      const s = pSrc[i],
        t = pDst[i];
      if (s >= n || t >= n || s === t) continue;
      const k = pKind[i];
      if (k !== KIND_NESTED && k !== KIND_RELATED) continue;
      tmpSrc[edgeLen] = s;
      tmpDst[edgeLen] = t;
      tmpKind[edgeLen] = k;
      kindCounts[k]++;
      edgeLen++;
    }
  } else {
    for (let i = 0; i < rawCount; i++) {
      const s = state.idToIndex.get(edges[i].source);
      const t = state.idToIndex.get(edges[i].target);
      if (s === undefined || t === undefined || s === t) continue;
      if (edges[i].kind !== 'nested' && edges[i].kind !== 'related') continue;
      const k = edges[i].kind === 'nested' ? KIND_NESTED : KIND_RELATED;
      tmpSrc[edgeLen] = s;
      tmpDst[edgeLen] = t;
      tmpKind[edgeLen] = k;
      kindCounts[k]++;
      edgeLen++;
    }
  }

  // Partition edges into 2 contiguous kind slices
  state.kindStart = [0, kindCounts[0]];
  state.kindEnd = [kindCounts[0], edgeLen];
  const writeAt = [...state.kindStart];
  state.edgeSrc = new Int32Array(edgeLen);
  state.edgeDst = new Int32Array(edgeLen);
  state.edgeKind = new Uint8Array(edgeLen);
  state.edgeVisible = new Uint8Array(edgeLen);
  for (let i = 0; i < edgeLen; i++) {
    const k = tmpKind[i];
    const pos = writeAt[k]++;
    state.edgeSrc[pos] = tmpSrc[i];
    state.edgeDst[pos] = tmpDst[i];
    state.edgeKind[pos] = k;
  }

  state.adjBuilt = false;
  state.adjStart = new Int32Array(0);
  state.adjNeighbors = new Int32Array(0);
  state.adjEdgeKind = new Uint8Array(0);

  // O(N + D) counting sort descending by degree so LOD labels & occupancy prioritize hubs
  const degCap = Math.min(maxDeg, 65535);
  const degCounts = new Int32Array(degCap + 1);
  for (let i = 0; i < n; i++) {
    if (i === centerIdx) continue;
    const d = nodes[i].degree;
    degCounts[d < degCap ? d : degCap]++;
  }
  const degOffsets = new Int32Array(degCap + 1);
  let cursor = centerIdx >= 0 ? 1 : 0;
  if (centerIdx >= 0) state.degOrder[0] = centerIdx;
  for (let d = degCap; d >= 0; d--) {
    degOffsets[d] = cursor;
    cursor += degCounts[d];
  }
  for (let i = 0; i < n; i++) {
    if (i === centerIdx) continue;
    const d = nodes[i].degree;
    state.degOrder[degOffsets[d < degCap ? d : degCap]++] = i;
  }

  hooks.recomputeVisibility();
  state.physics.ensurePool(Math.max(64, Math.min(n, state.activeIdx.length || n) * 4));
  state.alpha = 1;

  const warmup = n <= 600 ? 60 : n <= 2000 ? 25 : n <= 15000 ? 8 : 1;
  for (let i = 0; i < warmup; i++) hooks.stepPhysics();
  state.physics.startWorkerIfSupported(
    hooks.physicsBuffers(),
    () => state.destroyed,
    (nx, ny, nextAlpha) => {
      state.x = nx;
      state.y = ny;
      state.alpha = nextAlpha;
      state.gridDirty = true;
      state.requestFrame();
    },
    () => {
      state.alpha = 0;
    },
  );
  hooks.resetView();
  state.requestFrame();
}
