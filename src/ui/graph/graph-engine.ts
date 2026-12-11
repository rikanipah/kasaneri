/** 高帧率力导向图谱引擎：扁平 TypedArray + 视口裁剪 + LOD 标签避让与空间网格命中。 */
import { GraphPhysicsSolver, type GraphPhysicsBuffers } from './graph-physics';

export interface EngineNode {
  id: string;
  title: string;
  folderId: string | null;
  degree: number;
}

export interface EngineEdge {
  source: string;
  target: string;
  kind: 'nested' | 'related' | 'memory';
}

export interface GraphPhysicsOptions {
  repel: number;
  linkDist: number;
  centerPull: number;
  showOrphans: boolean;
  showNested: boolean;
  showRelated: boolean;
  showMemory: boolean;
  colorByFolder: boolean;
}

export interface GraphEngineCallbacks {
  onHover?: (node: EngineNode | null) => void;
  onSelect?: (node: EngineNode | null) => void;
  onOpen?: (node: EngineNode) => void;
  onContextMenu?: (node: EngineNode, clientX: number, clientY: number) => void;
}

const FOLDER_PALETTE = [
  '#a9dbc2',
  '#7eafff',
  '#f2d680',
  '#e08a7a',
  '#b89bf5',
  '#76d1d8',
  '#e8a87c',
  '#c3d97c',
  '#d896c8',
  '#89b4fa',
];

const KIND_NESTED = 0;
const KIND_RELATED = 1;
const KIND_MEMORY = 2;

export class ForceGraphEngine {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private cb: GraphEngineCallbacks;
  private nodes: EngineNode[] = [];
  private idToIndex = new Map<string, number>();
  private idMapBuilt = false;
  private readonly physics = new GraphPhysicsSolver();
  private adjBuilt = false;
  private adjStart = new Int32Array(0);
  private adjNeighbors = new Int32Array(0);
  private adjEdgeKind = new Uint8Array(0);
  private folderColors = new Map<string, string>();
  private nodeColorIdx = new Uint8Array(0);
  private centerIndex = -1;

  // Flat typed arrays for zero-GC physics & rendering
  private x: Float32Array = new Float32Array(0);
  private y: Float32Array = new Float32Array(0);
  private vx: Float32Array = new Float32Array(0);
  private vy: Float32Array = new Float32Array(0);
  private radius: Float32Array = new Float32Array(0);
  private visible = new Uint8Array(0);
  private activeIdx = new Int32Array(0);
  private degOrder = new Int32Array(0);
  private edgeSrc = new Int32Array(0);
  private edgeDst = new Int32Array(0);
  private edgeKind = new Uint8Array(0);
  private edgeVisible = new Uint8Array(0);
  private kindStart = [0, 0, 0];
  private kindEnd = [0, 0, 0];

  // Spatial hit-test grid (64x64 zero-GC) & pixel occupancy bitmap
  private readonly gridDim = 64;
  private gridHead = new Int32Array(64 * 64);
  private gridNext = new Int32Array(0);
  private gridMinX = 0;
  private gridMinY = 0;
  private gridInvW = 1;
  private gridInvH = 1;
  private gridDirty = true;
  private pixelGrid = new Uint8Array(0);

  // Camera & interaction
  private width = 800;
  private height = 600;
  private dpr = 1;
  private camX = 0;
  private camY = 0;
  private zoom = 1;
  private alpha = 0;
  private rafId = 0;
  private dirty = false;
  private destroyed = false;

  private hoverIndex = -1;
  private selectedIndex = -1;
  private dragIndex = -1;
  private panning = false;
  private pointerDownX = 0;
  private pointerDownY = 0;
  private lastPointerX = 0;
  private lastPointerY = 0;
  private moved = false;
  private searchMatches = new Set<number>();

  private opts: GraphPhysicsOptions = {
    repel: 420,
    linkDist: 86,
    centerPull: 0.035,
    showOrphans: true,
    showNested: true,
    showRelated: true,
    showMemory: true,
    colorByFolder: true,
  };

  private resizeObserver: ResizeObserver;

  constructor(canvas: HTMLCanvasElement, callbacks: GraphEngineCallbacks = {}) {
    this.canvas = canvas;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D unavailable');
    this.ctx = ctx;
    this.cb = callbacks;

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(canvas);
    this.resize();
    this.bindEvents();
  }

  setOptions(patch: Partial<GraphPhysicsOptions>, reheat = true) {
    const filterChanged =
      patch.showOrphans !== undefined ||
      patch.showNested !== undefined ||
      patch.showRelated !== undefined ||
      patch.showMemory !== undefined;
    Object.assign(this.opts, patch);
    if (filterChanged) this.recomputeVisibility();
    if (reheat) this.alpha = Math.max(this.alpha, 0.35);
    this.requestFrame();
  }

  setSearch(query: string): number {
    this.searchMatches.clear();
    const q = query.trim().toLowerCase();
    if (q) {
      for (let i = 0; i < this.nodes.length; i++) {
        if (!this.visible[i]) continue;
        if (this.nodes[i].title.toLowerCase().includes(q)) this.searchMatches.add(i);
      }
    }
    this.requestFrame();
    return this.searchMatches.size;
  }

  focusFirstMatch(): EngineNode | null {
    for (const idx of this.searchMatches) {
      this.focusNodeByIndex(idx);
      return this.nodes[idx];
    }
    return null;
  }

  focusNode(id: string) {
    let idx: number | undefined;
    if (this.idMapBuilt) {
      idx = this.idToIndex.get(id);
    } else {
      for (let i = 0; i < this.nodes.length; i++) {
        if (this.nodes[i].id === id) {
          idx = i;
          break;
        }
      }
    }
    if (idx !== undefined) this.focusNodeByIndex(idx);
  }

  private focusNodeByIndex(idx: number) {
    this.selectedIndex = idx;
    this.camX = this.x[idx];
    this.camY = this.y[idx];
    this.zoom = Math.max(this.zoom, 1.35);
    this.cb.onSelect?.(this.nodes[idx]);
    this.requestFrame();
  }

  resetView() {
    const n = this.nodes.length;
    if (!n) {
      this.camX = 0;
      this.camY = 0;
      this.zoom = 1;
      this.requestFrame();
      return;
    }
    let minX = Infinity,
      maxX = -Infinity,
      minY = Infinity,
      maxY = -Infinity;
    let count = 0;
    for (let i = 0; i < n; i++) {
      if (!this.visible[i]) continue;
      count++;
      if (this.x[i] < minX) minX = this.x[i];
      if (this.x[i] > maxX) maxX = this.x[i];
      if (this.y[i] < minY) minY = this.y[i];
      if (this.y[i] > maxY) maxY = this.y[i];
    }
    if (!count) {
      this.camX = 0;
      this.camY = 0;
      this.zoom = 1;
    } else {
      this.camX = (minX + maxX) * 0.5;
      this.camY = (minY + maxY) * 0.5;
      const spanX = Math.max(80, maxX - minX + 120);
      const spanY = Math.max(80, maxY - minY + 120);
      const fit = Math.min(this.width / spanX, this.height / spanY);
      this.zoom = Math.max(0.08, Math.min(2.2, fit));
    }
    this.requestFrame();
  }

  setData(
    nodes: EngineNode[],
    edges: EngineEdge[],
    centerId: string | null,
    packedEdges?: { src: Uint32Array; dst: Uint32Array; kind: Uint8Array },
  ) {
    this.physics.reset();
    this.nodes = nodes;
    this.idToIndex.clear();
    this.idMapBuilt = !packedEdges || nodes.length <= 100_000;
    this.folderColors.clear();
    this.hoverIndex = -1;
    this.selectedIndex = -1;
    this.dragIndex = -1;
    this.gridDirty = true;

    const n = nodes.length;
    this.x = new Float32Array(n);
    this.y = new Float32Array(n);
    this.vx = new Float32Array(n);
    this.vy = new Float32Array(n);
    this.radius = new Float32Array(n);
    this.visible = new Uint8Array(n);
    this.degOrder = new Int32Array(n);
    this.nodeColorIdx = new Uint8Array(n);
    this.gridNext = new Int32Array(n);

    const folderIndexMap = new Map<string, number>();
    const nodeFolderIdx = new Int32Array(n);
    let folderCount = 0;
    let centerIdx = -1;
    let maxDeg = 0;
    const buildIdMap = this.idMapBuilt;
    for (let i = 0; i < n; i++) {
      const node = nodes[i];
      if (buildIdMap) this.idToIndex.set(node.id, i);
      if (centerId && node.id === centerId) centerIdx = i;
      const fk = node.folderId || '__default__';
      let fIdx = folderIndexMap.get(fk);
      if (fIdx === undefined) {
        fIdx = folderCount++;
        folderIndexMap.set(fk, fIdx);
        this.folderColors.set(fk, FOLDER_PALETTE[fIdx % FOLDER_PALETTE.length]);
      }
      nodeFolderIdx[i] = fIdx;
      this.nodeColorIdx[i] = fIdx % FOLDER_PALETTE.length;
      if (node.degree > maxDeg) maxDeg = node.degree;
    }
    this.centerIndex = centerIdx;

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
        this.x[idx] = 0;
        this.y[idx] = 0;
      } else {
        const rad = innerSpread * Math.sqrt(rank + 1);
        if (rad > maxInnerR) maxInnerR = rad;
        const angle = rank * goldenAngle;
        this.x[idx] = Math.cos(angle) * rad;
        this.y[idx] = Math.sin(angle) * rad;
      }
      const d = nodes[idx].degree;
      this.radius[idx] = Math.min(20, 6.5 + Math.sqrt(d) * 2.2) + (idx === centerIdx ? 3 : 0);
    }
    const outerBaseR = connTotal > 0 ? maxInnerR + 110 : 80;
    const outerStep = Math.max(26, 260 / Math.sqrt(Math.max(1, orphTotal)));
    for (let rank = 0; rank < orphTotal; rank++) {
      const idx = orphanIdx[rank];
      const ring = Math.floor(rank / 36);
      const rad = outerBaseR + ring * outerStep * 1.4;
      const angle = (rank / Math.max(1, Math.min(36, orphTotal - ring * 36))) * Math.PI * 2 + ring * 0.35;
      this.x[idx] = Math.cos(angle) * rad;
      this.y[idx] = Math.sin(angle) * rad;
      this.radius[idx] = 6.5;
    }

    // Build compact kind-partitioned edge arrays (CSR adjacency built lazily on focus)
    const rawCount = packedEdges ? packedEdges.src.length : edges.length;
    const tmpSrc = new Int32Array(rawCount);
    const tmpDst = new Int32Array(rawCount);
    const tmpKind = new Uint8Array(rawCount);
    const kindCounts = [0, 0, 0];
    let edgeLen = 0;

    if (packedEdges) {
      const pSrc = packedEdges.src,
        pDst = packedEdges.dst,
        pKind = packedEdges.kind;
      for (let i = 0; i < rawCount; i++) {
        const s = pSrc[i],
          t = pDst[i];
        if (s >= n || t >= n || s === t) continue;
        const k = pKind[i] <= 2 ? pKind[i] : KIND_RELATED;
        tmpSrc[edgeLen] = s;
        tmpDst[edgeLen] = t;
        tmpKind[edgeLen] = k;
        kindCounts[k]++;
        edgeLen++;
      }
    } else {
      for (let i = 0; i < rawCount; i++) {
        const s = this.idToIndex.get(edges[i].source);
        const t = this.idToIndex.get(edges[i].target);
        if (s === undefined || t === undefined || s === t) continue;
        const k = edges[i].kind === 'nested' ? KIND_NESTED : edges[i].kind === 'memory' ? KIND_MEMORY : KIND_RELATED;
        tmpSrc[edgeLen] = s;
        tmpDst[edgeLen] = t;
        tmpKind[edgeLen] = k;
        kindCounts[k]++;
        edgeLen++;
      }
    }

    // Partition edges into 3 contiguous kind slices
    this.kindStart = [0, kindCounts[0], kindCounts[0] + kindCounts[1]];
    this.kindEnd = [kindCounts[0], kindCounts[0] + kindCounts[1], edgeLen];
    const writeAt = [this.kindStart[0], this.kindStart[1], this.kindStart[2]];
    this.edgeSrc = new Int32Array(edgeLen);
    this.edgeDst = new Int32Array(edgeLen);
    this.edgeKind = new Uint8Array(edgeLen);
    this.edgeVisible = new Uint8Array(edgeLen);
    for (let i = 0; i < edgeLen; i++) {
      const k = tmpKind[i];
      const pos = writeAt[k]++;
      this.edgeSrc[pos] = tmpSrc[i];
      this.edgeDst[pos] = tmpDst[i];
      this.edgeKind[pos] = k;
    }

    this.adjBuilt = false;
    this.adjStart = new Int32Array(0);
    this.adjNeighbors = new Int32Array(0);
    this.adjEdgeKind = new Uint8Array(0);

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
    if (centerIdx >= 0) this.degOrder[0] = centerIdx;
    for (let d = degCap; d >= 0; d--) {
      degOffsets[d] = cursor;
      cursor += degCounts[d];
    }
    for (let i = 0; i < n; i++) {
      if (i === centerIdx) continue;
      const d = nodes[i].degree;
      this.degOrder[degOffsets[d < degCap ? d : degCap]++] = i;
    }

    this.recomputeVisibility();
    this.physics.ensurePool(Math.max(64, Math.min(n, this.activeIdx.length || n) * 4));
    this.alpha = 1;

    const warmup = n <= 600 ? 60 : n <= 2000 ? 25 : n <= 15000 ? 8 : 1;
    for (let i = 0; i < warmup; i++) this.stepPhysics();
    this.physics.startWorkerIfSupported(
      this.physicsBuffers(),
      () => this.destroyed,
      (nx, ny, nextAlpha) => {
        this.x = nx;
        this.y = ny;
        this.alpha = nextAlpha;
        this.gridDirty = true;
        this.requestFrame();
      },
      () => {
        this.alpha = 0;
      },
    );
    this.resetView();
    this.requestFrame();
  }

  getVisibleCounts(): { nodes: number; edges: number } {
    let nc = 0,
      ec = 0;
    for (let i = 0; i < this.visible.length; i++) if (this.visible[i]) nc++;
    for (let i = 0; i < this.edgeVisible.length; i++) if (this.edgeVisible[i]) ec++;
    return { nodes: nc, edges: ec };
  }

  private recomputeVisibility() {
    const n = this.nodes.length;
    const m = this.edgeSrc.length;
    const deg = new Int32Array(n);
    for (let i = 0; i < m; i++) {
      const k = this.edgeKind[i];
      const on =
        (k === KIND_NESTED && this.opts.showNested) ||
        (k === KIND_RELATED && this.opts.showRelated) ||
        (k === KIND_MEMORY && this.opts.showMemory);
      this.edgeVisible[i] = on ? 1 : 0;
      if (on) {
        deg[this.edgeSrc[i]]++;
        deg[this.edgeDst[i]]++;
      }
    }
    let activeCount = 0;
    for (let i = 0; i < n; i++) {
      const keep = this.opts.showOrphans || deg[i] > 0 || i === this.centerIndex;
      this.visible[i] = keep ? 1 : 0;
      this.radius[i] = Math.min(20, 6.5 + Math.sqrt(deg[i]) * 2.2) + (i === this.centerIndex ? 3 : 0);
      if (keep && (deg[i] > 0 || i === this.centerIndex)) activeCount++;
    }
    this.activeIdx = new Int32Array(activeCount);
    let ai = 0;
    for (let i = 0; i < n; i++) {
      if (this.visible[i] && (deg[i] > 0 || i === this.centerIndex)) this.activeIdx[ai++] = i;
    }
    this.physics.markQuadDirty();
    this.gridDirty = true;
    for (let i = 0; i < m; i++) {
      if (this.edgeVisible[i] && (!this.visible[this.edgeSrc[i]] || !this.visible[this.edgeDst[i]])) {
        this.edgeVisible[i] = 0;
      }
    }
  }

  private physicsBuffers(): GraphPhysicsBuffers {
    return {
      nodeCount: this.nodes.length,
      x: this.x,
      y: this.y,
      vx: this.vx,
      vy: this.vy,
      activeIdx: this.activeIdx,
      edgeSrc: this.edgeSrc,
      edgeDst: this.edgeDst,
      edgeVisible: this.edgeVisible,
      centerIndex: this.centerIndex,
      dragIndex: this.dragIndex,
      alpha: this.alpha,
      opts: this.opts,
    };
  }

  private stepPhysics() {
    const res = this.physics.stepSync(this.physicsBuffers());
    this.alpha = res.nextAlpha;
    if (res.moved) this.gridDirty = true;
  }

  private ensureAdjacency(): void {
    if (this.adjBuilt) return;
    const n = this.nodes.length;
    const m = this.edgeSrc.length;
    const adjDeg = new Int32Array(n);
    for (let i = 0; i < m; i++) {
      adjDeg[this.edgeSrc[i]]++;
      adjDeg[this.edgeDst[i]]++;
    }
    this.adjStart = new Int32Array(n + 1);
    for (let i = 0; i < n; i++) this.adjStart[i + 1] = this.adjStart[i] + adjDeg[i];
    const totalAdj = this.adjStart[n];
    this.adjNeighbors = new Int32Array(totalAdj);
    this.adjEdgeKind = new Uint8Array(totalAdj);
    const adjCursor = new Int32Array(this.adjStart.subarray(0, n));
    for (let i = 0; i < m; i++) {
      const s = this.edgeSrc[i],
        t = this.edgeDst[i],
        k = this.edgeKind[i];
      const ps = adjCursor[s]++;
      this.adjNeighbors[ps] = t;
      this.adjEdgeKind[ps] = k;
      const pt = adjCursor[t]++;
      this.adjNeighbors[pt] = s;
      this.adjEdgeKind[pt] = k;
    }
    this.adjBuilt = true;
  }

  private collectFocusData(focusIdx: number): { neighbors: Set<number>; edges: Array<[number, number]> | null } {
    const neighbors = new Set<number>([focusIdx]);
    const m = this.edgeSrc.length;
    if (m > 2_000_000) {
      const edges: Array<[number, number]> = [];
      const src = this.edgeSrc,
        dst = this.edgeDst,
        kind = this.edgeKind,
        vis = this.edgeVisible;
      for (let i = 0; i < m; i++) {
        if (!vis[i]) continue;
        const s = src[i],
          t = dst[i];
        if (s === focusIdx) {
          neighbors.add(t);
          edges.push([t, kind[i]]);
        } else if (t === focusIdx) {
          neighbors.add(s);
          edges.push([s, kind[i]]);
        }
      }
      return { neighbors, edges };
    }
    this.ensureAdjacency();
    const a0 = this.adjStart[focusIdx],
      a1 = this.adjStart[focusIdx + 1];
    for (let i = a0; i < a1; i++) neighbors.add(this.adjNeighbors[i]);
    return { neighbors, edges: null };
  }

  private render() {
    const ctx = this.ctx;
    const w = this.width,
      h = this.height;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = '#1c1c1c';
    ctx.fillRect(0, 0, w, h);

    const n = this.nodes.length;
    if (!n) return;

    const halfW = w * 0.5,
      halfH = h * 0.5;
    const z = this.zoom;
    const cx = this.camX,
      cy = this.camY;
    const minWX = cx - (halfW + 40) / z;
    const maxWX = cx + (halfW + 40) / z;
    const minWY = cy - (halfH + 40) / z;
    const maxWY = cy + (halfH + 40) / z;

    const focusIdx = this.hoverIndex !== -1 ? this.hoverIndex : this.selectedIndex;
    let neighbors: Set<number> | null = null;
    let focusEdges: Array<[number, number]> | null = null;
    if (focusIdx !== -1) {
      const focus = this.collectFocusData(focusIdx);
      neighbors = focus.neighbors;
      focusEdges = focus.edges;
    }
    const hasSearch = this.searchMatches.size > 0;

    // 1. Draw edges using pre-partitioned kind slices & LOD cap
    const m = this.edgeSrc.length;
    const edgeStep = z < 0.35 && m > 60000 ? Math.max(1, Math.ceil(m / 45000)) : 1;
    const drawEdgeSlice = (kind: number, color: string, lineWidth: number) => {
      const start = this.kindStart[kind],
        end = this.kindEnd[kind];
      if (start >= end) return;
      ctx.beginPath();
      ctx.strokeStyle = color;
      ctx.lineWidth = lineWidth;
      let any = false;
      for (let i = start; i < end; i += edgeStep) {
        if (!this.edgeVisible[i]) continue;
        const s = this.edgeSrc[i],
          t = this.edgeDst[i];
        if (focusIdx !== -1 && (s === focusIdx || t === focusIdx)) continue;
        const x1 = this.x[s],
          y1 = this.y[s],
          x2 = this.x[t],
          y2 = this.y[t];
        if (
          (x1 < minWX && x2 < minWX) ||
          (x1 > maxWX && x2 > maxWX) ||
          (y1 < minWY && y2 < minWY) ||
          (y1 > maxWY && y2 > maxWY)
        )
          continue;
        const sx1 = (x1 - cx) * z + halfW,
          sy1 = (y1 - cy) * z + halfH;
        const sx2 = (x2 - cx) * z + halfW,
          sy2 = (y2 - cy) * z + halfH;
        ctx.moveTo(sx1, sy1);
        ctx.lineTo(sx2, sy2);
        any = true;
      }
      if (any) ctx.stroke();
    };

    const dimAlpha = focusIdx !== -1 ? 0.1 : 0.48;
    const baseW = Math.max(1.0, Math.min(2.0, z * 1.15));
    drawEdgeSlice(KIND_NESTED, `rgba(169,219,194,${dimAlpha})`, baseW);
    drawEdgeSlice(KIND_RELATED, `rgba(224,108,90,${dimAlpha})`, baseW);
    drawEdgeSlice(KIND_MEMORY, `rgba(180,150,239,${dimAlpha})`, baseW);

    // Focus edges via lazy CSR or linear scan for massive edge sets
    if (focusIdx !== -1) {
      const fx = (this.x[focusIdx] - cx) * z + halfW;
      const fy = (this.y[focusIdx] - cy) * z + halfH;
      const focusColors = ['rgba(169,219,194,0.95)', 'rgba(224,108,90,0.95)', 'rgba(180,150,239,0.95)'];
      const kindOn = [this.opts.showNested, this.opts.showRelated, this.opts.showMemory];
      ctx.lineWidth = Math.max(1.6, baseW * 1.5);
      if (focusEdges) {
        for (let k = 0; k < 3; k++) {
          if (!kindOn[k]) continue;
          ctx.beginPath();
          ctx.strokeStyle = focusColors[k];
          let any = false;
          for (let i = 0; i < focusEdges.length; i++) {
            const [nb, ek] = focusEdges[i];
            if (ek !== k || !this.visible[nb]) continue;
            const tx = (this.x[nb] - cx) * z + halfW;
            const ty = (this.y[nb] - cy) * z + halfH;
            ctx.moveTo(fx, fy);
            ctx.lineTo(tx, ty);
            any = true;
          }
          if (any) ctx.stroke();
        }
      } else {
        const a0 = this.adjStart[focusIdx],
          a1 = this.adjStart[focusIdx + 1];
        for (let k = 0; k < 3; k++) {
          if (!kindOn[k]) continue;
          ctx.beginPath();
          ctx.strokeStyle = focusColors[k];
          let any = false;
          for (let i = a0; i < a1; i++) {
            if (this.adjEdgeKind[i] !== k) continue;
            const nb = this.adjNeighbors[i];
            if (!this.visible[nb]) continue;
            const tx = (this.x[nb] - cx) * z + halfW;
            const ty = (this.y[nb] - cy) * z + halfH;
            ctx.moveTo(fx, fy);
            ctx.lineTo(tx, ty);
            any = true;
          }
          if (any) ctx.stroke();
        }
      }
    }

    // 2. Draw nodes with screen-space 2x2px occupancy culling & batched rect LOD
    const useLod = n > 10000;
    const gridW = Math.ceil(w / 2) + 1;
    const gridH = Math.ceil(h / 2) + 1;
    if (useLod) {
      if (this.pixelGrid.length < gridW * gridH) this.pixelGrid = new Uint8Array(gridW * gridH);
      else this.pixelGrid.fill(0, 0, gridW * gridH);
    }
    const zoomScale = Math.min(1.8, Math.pow(z, 0.55));
    const order = useLod ? this.degOrder : null;
    for (let k = 0; k < n; k++) {
      const i = order ? order[k] : k;
      if (!this.visible[i]) continue;
      const wx = this.x[i],
        wy = this.y[i];
      if (wx < minWX || wx > maxWX || wy < minWY || wy > maxWY) continue;
      const sx = (wx - cx) * z + halfW;
      const sy = (wy - cy) * z + halfH;
      const sr = Math.max(2.0, this.radius[i] * zoomScale);

      const isFocus = i === focusIdx;
      const isNeighbor = neighbors ? neighbors.has(i) : true;
      const isMatch = hasSearch && this.searchMatches.has(i);
      const dimmed = (neighbors && !isNeighbor) || (hasSearch && !isMatch && !isFocus);

      if (useLod && !isFocus && !isMatch && i !== this.centerIndex && sr < 4.5) {
        const gx = (sx * 0.5) | 0,
          gy = (sy * 0.5) | 0;
        if (gx >= 0 && gx < gridW && gy >= 0 && gy < gridH) {
          const cell = gy * gridW + gx;
          if (this.pixelGrid[cell]) continue;
          this.pixelGrid[cell] = 1;
        }
      }

      const baseColor = this.opts.colorByFolder ? FOLDER_PALETTE[this.nodeColorIdx[i]] : '#a9dbc2';
      ctx.globalAlpha = dimmed ? 0.14 : 1;
      ctx.fillStyle = isFocus ? '#ffffff' : baseColor;
      if (useLod && sr < 2.8) {
        ctx.fillRect(sx - sr, sy - sr, sr * 2, sr * 2);
      } else {
        ctx.beginPath();
        ctx.arc(sx, sy, Math.max(3.8, sr), 0, Math.PI * 2);
        ctx.fill();
      }

      if (isFocus || i === this.centerIndex || isMatch) {
        ctx.beginPath();
        ctx.arc(sx, sy, Math.max(3.8, sr) + 3.5, 0, Math.PI * 2);
        ctx.strokeStyle = isMatch ? '#f2d680' : '#8a5cf5';
        ctx.lineWidth = isFocus ? 2.2 : 1.6;
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;

    // 3. LOD labels with smooth zoom fade & screen-space AABB collision avoidance
    const labelFade = Math.max(0, Math.min(1, (z - 0.52) / 0.45));
    const showLabelsThreshold = labelFade > 0.05 || focusIdx !== -1 || hasSearch;
    if (showLabelsThreshold) {
      const fontSize = Math.max(11, Math.min(13.5, 10.5 + z * 1.8));
      ctx.font = `500 ${fontSize}px Inter,"Microsoft YaHei UI",sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      const maxLabels = z > 1.3 ? 180 : z > 0.8 ? 80 : 32;
      const boxes: Array<[number, number, number, number]> = [];
      let drawn = 0;

      const tryDrawLabel = (idx: number, force = false) => {
        if (!this.visible[idx]) return;
        const wx = this.x[idx],
          wy = this.y[idx];
        if (wx < minWX || wx > maxWX || wy < minWY || wy > maxWY) return;
        const sx = (wx - cx) * z + halfW;
        const sy = (wy - cy) * z + halfH;
        const sr = Math.max(3.8, this.radius[idx] * Math.min(1.8, Math.pow(z, 0.55)));
        const raw = this.nodes[idx].title || this.nodes[idx].id;
        const limit = force ? 24 : 16;
        const label = raw.length > limit ? raw.slice(0, limit - 1) + '…' : raw;
        const tw = ctx.measureText(label).width;
        const bx1 = sx - tw * 0.5 - 6,
          by1 = sy + sr + 5;
        const bx2 = sx + tw * 0.5 + 6,
          by2 = by1 + fontSize + 5;
        if (!force) {
          for (let k = 0; k < boxes.length; k++) {
            const b = boxes[k];
            if (bx1 < b[2] && bx2 > b[0] && by1 < b[3] && by2 > b[1]) return;
          }
        }
        boxes.push([bx1, by1, bx2, by2]);
        const isHot = idx === focusIdx || (neighbors && neighbors.has(idx)) || this.searchMatches.has(idx);
        const alpha = isHot ? 0.96 : 0.78 * labelFade;
        if (alpha <= 0.04) return;
        ctx.fillStyle = isHot ? `rgba(244,244,244,${alpha})` : `rgba(218,218,218,${alpha})`;
        ctx.fillText(label, sx, by1);
        drawn++;
      };

      if (focusIdx !== -1) tryDrawLabel(focusIdx, true);
      if (neighbors) {
        for (const nb of neighbors) {
          if (nb !== focusIdx && drawn < maxLabels) tryDrawLabel(nb, false);
        }
      }
      if (hasSearch) {
        for (const idx of this.searchMatches) {
          if (drawn < maxLabels) tryDrawLabel(idx, false);
        }
      }
      if (!neighbors && !hasSearch) {
        for (let k = 0; k < this.degOrder.length && drawn < maxLabels; k++) {
          tryDrawLabel(this.degOrder[k], false);
        }
      }
    }
  }

  private requestFrame() {
    if (this.destroyed) return;
    this.dirty = true;
    if (this.rafId) return;
    this.rafId = requestAnimationFrame(() => this.tick());
  }

  private tick() {
    this.rafId = 0;
    if (this.destroyed) return;
    if (this.alpha > 0) {
      if (this.physics.hasWorker()) {
        this.physics.requestWorkerStep(
          this.alpha,
          this.dragIndex,
          this.dragIndex >= 0 ? this.x[this.dragIndex] : 0,
          this.dragIndex >= 0 ? this.y[this.dragIndex] : 0,
        );
      } else {
        this.stepPhysics();
      }
    }
    if (this.dirty || this.alpha > 0) {
      this.dirty = false;
      this.render();
    }
    if (this.alpha > 0 && !this.physics.hasWorker()) this.requestFrame();
  }

  private screenToWorld(clientX: number, clientY: number): [number, number] {
    const rect = this.canvas.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    return [(sx - this.width * 0.5) / this.zoom + this.camX, (sy - this.height * 0.5) / this.zoom + this.camY];
  }

  private rebuildSpatialGrid() {
    const n = this.nodes.length;
    this.gridHead.fill(-1);
    let minX = Infinity,
      maxX = -Infinity,
      minY = Infinity,
      maxY = -Infinity;
    for (let i = 0; i < n; i++) {
      if (!this.visible[i]) continue;
      if (this.x[i] < minX) minX = this.x[i];
      if (this.x[i] > maxX) maxX = this.x[i];
      if (this.y[i] < minY) minY = this.y[i];
      if (this.y[i] > maxY) maxY = this.y[i];
    }
    if (!Number.isFinite(minX)) {
      this.gridDirty = false;
      return;
    }
    const dim = this.gridDim;
    this.gridMinX = minX;
    this.gridMinY = minY;
    this.gridInvW = (dim - 1) / Math.max(1, maxX - minX);
    this.gridInvH = (dim - 1) / Math.max(1, maxY - minY);
    for (let i = 0; i < n; i++) {
      if (!this.visible[i]) continue;
      const gx = Math.max(0, Math.min(dim - 1, ((this.x[i] - minX) * this.gridInvW) | 0));
      const gy = Math.max(0, Math.min(dim - 1, ((this.y[i] - minY) * this.gridInvH) | 0));
      const cell = gy * dim + gx;
      this.gridNext[i] = this.gridHead[cell];
      this.gridHead[cell] = i;
    }
    this.gridDirty = false;
  }

  private hitTest(clientX: number, clientY: number): number {
    const [wx, wy] = this.screenToWorld(clientX, clientY);
    const pad = 8 / this.zoom;
    const zoomDiv = Math.max(0.5, Math.pow(this.zoom, 0.45));
    let best = -1;
    let bestDistSq = Infinity;
    const n = this.nodes.length;
    if (n > 2000) {
      if (this.gridDirty) this.rebuildSpatialGrid();
      const dim = this.gridDim;
      const cx = Math.max(0, Math.min(dim - 1, ((wx - this.gridMinX) * this.gridInvW) | 0));
      const cy = Math.max(0, Math.min(dim - 1, ((wy - this.gridMinY) * this.gridInvH) | 0));
      for (let gy = Math.max(0, cy - 1); gy <= Math.min(dim - 1, cy + 1); gy++) {
        for (let gx = Math.max(0, cx - 1); gx <= Math.min(dim - 1, cx + 1); gx++) {
          for (let i = this.gridHead[gy * dim + gx]; i !== -1; i = this.gridNext[i]) {
            const dx = wx - this.x[i],
              dy = wy - this.y[i];
            const hitR = this.radius[i] / zoomDiv + pad;
            const dSq = dx * dx + dy * dy;
            if (dSq <= hitR * hitR && dSq < bestDistSq) {
              bestDistSq = dSq;
              best = i;
            }
          }
        }
      }
      return best;
    }
    for (let i = 0; i < n; i++) {
      if (!this.visible[i]) continue;
      const dx = wx - this.x[i];
      const dy = wy - this.y[i];
      const hitR = this.radius[i] / zoomDiv + pad;
      const dSq = dx * dx + dy * dy;
      if (dSq <= hitR * hitR && dSq < bestDistSq) {
        bestDistSq = dSq;
        best = i;
      }
    }
    return best;
  }

  private resize() {
    const rect = this.canvas.getBoundingClientRect();
    this.width = Math.max(100, rect.width);
    this.height = Math.max(100, rect.height);
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.canvas.width = Math.round(this.width * this.dpr);
    this.canvas.height = Math.round(this.height * this.dpr);
    this.requestFrame();
  }

  private bindEvents() {
    this.canvas.addEventListener(
      'wheel',
      e => {
        e.preventDefault();
        const [wxBefore, wyBefore] = this.screenToWorld(e.clientX, e.clientY);
        const factor = Math.exp(-e.deltaY * 0.0014);
        this.zoom = Math.max(0.06, Math.min(6, this.zoom * factor));
        const [wxAfter, wyAfter] = this.screenToWorld(e.clientX, e.clientY);
        this.camX += wxBefore - wxAfter;
        this.camY += wyBefore - wyAfter;
        this.requestFrame();
      },
      { passive: false },
    );

    this.canvas.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      this.canvas.setPointerCapture(e.pointerId);
      this.pointerDownX = e.clientX;
      this.pointerDownY = e.clientY;
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;
      this.moved = false;
      const hit = this.hitTest(e.clientX, e.clientY);
      if (hit !== -1) {
        this.dragIndex = hit;
        this.alpha = Math.max(this.alpha, 0.3);
        this.canvas.style.cursor = 'grabbing';
      } else {
        this.panning = true;
        this.canvas.style.cursor = 'grabbing';
      }
      this.requestFrame();
    });

    this.canvas.addEventListener('pointermove', e => {
      const dx = e.clientX - this.lastPointerX;
      const dy = e.clientY - this.lastPointerY;
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;
      if (Math.hypot(e.clientX - this.pointerDownX, e.clientY - this.pointerDownY) > 4) this.moved = true;

      if (this.dragIndex !== -1) {
        const [wx, wy] = this.screenToWorld(e.clientX, e.clientY);
        this.x[this.dragIndex] = wx;
        this.y[this.dragIndex] = wy;
        this.vx[this.dragIndex] = 0;
        this.vy[this.dragIndex] = 0;
        this.alpha = Math.max(this.alpha, 0.28);
        this.requestFrame();
        return;
      }
      if (this.panning) {
        this.camX -= dx / this.zoom;
        this.camY -= dy / this.zoom;
        this.requestFrame();
        return;
      }
      const hit = this.hitTest(e.clientX, e.clientY);
      if (hit !== this.hoverIndex) {
        this.hoverIndex = hit;
        this.canvas.style.cursor = hit !== -1 ? 'pointer' : 'grab';
        this.cb.onHover?.(hit !== -1 ? this.nodes[hit] : null);
        this.requestFrame();
      }
    });

    const endPointer = () => {
      if (this.dragIndex !== -1 && !this.moved) {
        this.selectedIndex = this.dragIndex;
        this.cb.onSelect?.(this.nodes[this.dragIndex]);
      } else if (this.panning && !this.moved) {
        this.selectedIndex = -1;
        this.cb.onSelect?.(null);
      }
      this.dragIndex = -1;
      this.panning = false;
      this.canvas.style.cursor = this.hoverIndex !== -1 ? 'pointer' : 'grab';
      this.requestFrame();
    };
    this.canvas.addEventListener('pointerup', endPointer);
    this.canvas.addEventListener('pointercancel', endPointer);

    this.canvas.addEventListener('dblclick', e => {
      const hit = this.hitTest(e.clientX, e.clientY);
      if (hit !== -1) this.cb.onOpen?.(this.nodes[hit]);
    });

    this.canvas.addEventListener('contextmenu', e => {
      e.preventDefault();
      const hit = this.hitTest(e.clientX, e.clientY);
      if (hit !== -1) this.cb.onContextMenu?.(this.nodes[hit], e.clientX, e.clientY);
    });
  }

  destroy() {
    this.destroyed = true;
    this.physics.stopWorker();
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.resizeObserver.disconnect();
  }
}
