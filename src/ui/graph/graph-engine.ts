/** 高帧率力导向图谱引擎：扁平 TypedArray + 视口裁剪 + LOD 标签避让与空间网格命中。 */
import { setGraphEngineData } from './graph-engine-data';
import { bindGraphEvents } from './graph-engine-interaction';
import { renderGraphFrame } from './graph-engine-render';
import {
  KIND_NESTED,
  KIND_RELATED,
  type EngineEdge,
  type EngineNode,
  type GraphEngineCallbacks,
  type GraphEngineState,
  type GraphPhysicsOptions,
} from './graph-engine-types';
import { GraphPhysicsSolver, type GraphPhysicsBuffers } from './graph-physics';

export type { EngineEdge, EngineNode, GraphEngineCallbacks, GraphPhysicsOptions };

export class ForceGraphEngine {
  private readonly state: GraphEngineState;
  private rafId = 0;
  private dirty = false;
  private resizeObserver: ResizeObserver;
  private readonly themeObserver = new MutationObserver(() => this.requestFrame());

  constructor(canvas: HTMLCanvasElement, callbacks: GraphEngineCallbacks = {}) {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D unavailable');
    this.state = {
      canvas,
      ctx,
      cb: callbacks,
      physics: new GraphPhysicsSolver(),
      nodes: [],
      idToIndex: new Map(),
      idMapBuilt: false,
      adjBuilt: false,
      adjStart: new Int32Array(0),
      adjNeighbors: new Int32Array(0),
      adjEdgeKind: new Uint8Array(0),
      folderColors: new Map(),
      nodeColorIdx: new Uint8Array(0),
      centerIndex: -1,
      x: new Float32Array(0),
      y: new Float32Array(0),
      vx: new Float32Array(0),
      vy: new Float32Array(0),
      radius: new Float32Array(0),
      visible: new Uint8Array(0),
      activeIdx: new Int32Array(0),
      degOrder: new Int32Array(0),
      edgeSrc: new Int32Array(0),
      edgeDst: new Int32Array(0),
      edgeKind: new Uint8Array(0),
      edgeVisible: new Uint8Array(0),
      kindStart: [0, 0],
      kindEnd: [0, 0],
      gridDim: 64,
      gridHead: new Int32Array(64 * 64),
      gridNext: new Int32Array(0),
      gridMinX: 0,
      gridMinY: 0,
      gridInvW: 1,
      gridInvH: 1,
      gridDirty: true,
      pixelGrid: new Uint8Array(0),
      width: 800,
      height: 600,
      dpr: 1,
      camX: 0,
      camY: 0,
      zoom: 1,
      alpha: 0,
      destroyed: false,
      hoverIndex: -1,
      selectedIndex: -1,
      dragIndex: -1,
      panning: false,
      pointerDownX: 0,
      pointerDownY: 0,
      lastPointerX: 0,
      lastPointerY: 0,
      moved: false,
      searchMatches: new Set(),
      opts: {
        repel: 420,
        linkDist: 86,
        centerPull: 0.035,
        showOrphans: true,
        showNested: true,
        showRelated: true,
        colorByFolder: true,
      },
      requestFrame: () => this.requestFrame(),
    };
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(canvas);
    this.themeObserver.observe(document.documentElement, { attributeFilter: ['data-theme'] });
    this.resize();
    bindGraphEvents(this.state);
  }

  setOptions(patch: Partial<GraphPhysicsOptions>, reheat = true): void {
    const filterChanged =
      patch.showOrphans !== undefined || patch.showNested !== undefined || patch.showRelated !== undefined;
    Object.assign(this.state.opts, patch);
    if (filterChanged) this.recomputeVisibility();
    if (reheat) this.state.alpha = Math.max(this.state.alpha, 0.35);
    this.requestFrame();
  }

  setSearch(query: string): number {
    const s = this.state;
    s.searchMatches.clear();
    const q = query.trim().toLowerCase();
    if (q) {
      for (let i = 0; i < s.nodes.length; i++) {
        if (!s.visible[i]) continue;
        if (s.nodes[i].title.toLowerCase().includes(q)) s.searchMatches.add(i);
      }
    }
    this.requestFrame();
    return s.searchMatches.size;
  }

  focusFirstMatch(): EngineNode | null {
    for (const idx of this.state.searchMatches) {
      this.focusNodeByIndex(idx);
      return this.state.nodes[idx];
    }
    return null;
  }

  focusNode(id: string): void {
    const s = this.state;
    let idx: number | undefined;
    if (s.idMapBuilt) {
      idx = s.idToIndex.get(id);
    } else {
      for (let i = 0; i < s.nodes.length; i++) {
        if (s.nodes[i].id === id) {
          idx = i;
          break;
        }
      }
    }
    if (idx !== undefined) this.focusNodeByIndex(idx);
  }

  private focusNodeByIndex(idx: number): void {
    const s = this.state;
    s.selectedIndex = idx;
    s.camX = s.x[idx];
    s.camY = s.y[idx];
    s.zoom = Math.max(s.zoom, 1.35);
    s.cb.onSelect?.(s.nodes[idx]);
    this.requestFrame();
  }

  resetView(): void {
    const s = this.state;
    const n = s.nodes.length;
    if (!n) {
      s.camX = 0;
      s.camY = 0;
      s.zoom = 1;
      this.requestFrame();
      return;
    }
    let minX = Infinity,
      maxX = -Infinity,
      minY = Infinity,
      maxY = -Infinity;
    let count = 0;
    for (let i = 0; i < n; i++) {
      if (!s.visible[i]) continue;
      count++;
      if (s.x[i] < minX) minX = s.x[i];
      if (s.x[i] > maxX) maxX = s.x[i];
      if (s.y[i] < minY) minY = s.y[i];
      if (s.y[i] > maxY) maxY = s.y[i];
    }
    if (!count) {
      s.camX = 0;
      s.camY = 0;
      s.zoom = 1;
    } else {
      s.camX = (minX + maxX) * 0.5;
      s.camY = (minY + maxY) * 0.5;
      const spanX = Math.max(80, maxX - minX + 120);
      const spanY = Math.max(80, maxY - minY + 120);
      const fit = Math.min(s.width / spanX, s.height / spanY);
      s.zoom = Math.max(0.08, Math.min(2.2, fit));
    }
    this.requestFrame();
  }

  setData(
    nodes: EngineNode[],
    edges: EngineEdge[],
    centerId: string | null,
    packedEdges?: { src: Uint32Array; dst: Uint32Array; kind: Uint8Array },
  ): void {
    setGraphEngineData(this.state, nodes, edges, centerId, packedEdges, {
      recomputeVisibility: () => this.recomputeVisibility(),
      stepPhysics: () => this.stepPhysics(),
      physicsBuffers: () => this.physicsBuffers(),
      resetView: () => this.resetView(),
    });
  }

  getVisibleCounts(): { nodes: number; edges: number } {
    let nc = 0,
      ec = 0;
    for (let i = 0; i < this.state.visible.length; i++) if (this.state.visible[i]) nc++;
    for (let i = 0; i < this.state.edgeVisible.length; i++) if (this.state.edgeVisible[i]) ec++;
    return { nodes: nc, edges: ec };
  }

  private recomputeVisibility(): void {
    const s = this.state;
    const n = s.nodes.length;
    const m = s.edgeSrc.length;
    const deg = new Int32Array(n);
    for (let i = 0; i < m; i++) {
      const k = s.edgeKind[i];
      const on = (k === KIND_NESTED && s.opts.showNested) || (k === KIND_RELATED && s.opts.showRelated);
      s.edgeVisible[i] = on ? 1 : 0;
      if (on) {
        deg[s.edgeSrc[i]]++;
        deg[s.edgeDst[i]]++;
      }
    }
    let activeCount = 0;
    for (let i = 0; i < n; i++) {
      const keep = s.opts.showOrphans || deg[i] > 0 || i === s.centerIndex;
      s.visible[i] = keep ? 1 : 0;
      s.radius[i] = Math.min(20, 6.5 + Math.sqrt(deg[i]) * 2.2) + (i === s.centerIndex ? 3 : 0);
      if (keep && (deg[i] > 0 || i === s.centerIndex)) activeCount++;
    }
    s.activeIdx = new Int32Array(activeCount);
    let ai = 0;
    for (let i = 0; i < n; i++) {
      if (s.visible[i] && (deg[i] > 0 || i === s.centerIndex)) s.activeIdx[ai++] = i;
    }
    s.physics.markQuadDirty();
    s.gridDirty = true;
    for (let i = 0; i < m; i++) {
      if (s.edgeVisible[i] && (!s.visible[s.edgeSrc[i]] || !s.visible[s.edgeDst[i]])) {
        s.edgeVisible[i] = 0;
      }
    }
  }

  private physicsBuffers(): GraphPhysicsBuffers {
    const s = this.state;
    return {
      nodeCount: s.nodes.length,
      x: s.x,
      y: s.y,
      vx: s.vx,
      vy: s.vy,
      activeIdx: s.activeIdx,
      edgeSrc: s.edgeSrc,
      edgeDst: s.edgeDst,
      edgeVisible: s.edgeVisible,
      centerIndex: s.centerIndex,
      dragIndex: s.dragIndex,
      alpha: s.alpha,
      opts: s.opts,
    };
  }

  private stepPhysics(): void {
    const s = this.state;
    const res = s.physics.stepSync(this.physicsBuffers());
    s.alpha = res.nextAlpha;
    if (res.moved) s.gridDirty = true;
  }

  private ensureAdjacency(): void {
    const s = this.state;
    if (s.adjBuilt) return;
    const n = s.nodes.length;
    const m = s.edgeSrc.length;
    const adjDeg = new Int32Array(n);
    for (let i = 0; i < m; i++) {
      adjDeg[s.edgeSrc[i]]++;
      adjDeg[s.edgeDst[i]]++;
    }
    s.adjStart = new Int32Array(n + 1);
    for (let i = 0; i < n; i++) s.adjStart[i + 1] = s.adjStart[i] + adjDeg[i];
    const totalAdj = s.adjStart[n];
    s.adjNeighbors = new Int32Array(totalAdj);
    s.adjEdgeKind = new Uint8Array(totalAdj);
    const adjCursor = new Int32Array(s.adjStart.subarray(0, n));
    for (let i = 0; i < m; i++) {
      const src = s.edgeSrc[i],
        dst = s.edgeDst[i],
        k = s.edgeKind[i];
      const ps = adjCursor[src]++;
      s.adjNeighbors[ps] = dst;
      s.adjEdgeKind[ps] = k;
      const pt = adjCursor[dst]++;
      s.adjNeighbors[pt] = src;
      s.adjEdgeKind[pt] = k;
    }
    s.adjBuilt = true;
  }

  private requestFrame(): void {
    if (this.state.destroyed) return;
    this.dirty = true;
    if (this.rafId) return;
    this.rafId = requestAnimationFrame(() => this.tick());
  }

  private tick(): void {
    const s = this.state;
    this.rafId = 0;
    if (s.destroyed) return;
    if (s.alpha > 0) {
      if (s.physics.hasWorker()) {
        s.physics.requestWorkerStep(
          s.alpha,
          s.dragIndex,
          s.dragIndex >= 0 ? s.x[s.dragIndex] : 0,
          s.dragIndex >= 0 ? s.y[s.dragIndex] : 0,
        );
      } else {
        this.stepPhysics();
      }
    }
    if (this.dirty || s.alpha > 0) {
      this.dirty = false;
      renderGraphFrame(s, () => this.ensureAdjacency());
    }
    if (s.alpha > 0 && !s.physics.hasWorker()) this.requestFrame();
  }

  private resize(): void {
    const s = this.state;
    const rect = s.canvas.getBoundingClientRect();
    s.width = Math.max(100, rect.width);
    s.height = Math.max(100, rect.height);
    s.dpr = Math.min(2, window.devicePixelRatio || 1);
    s.canvas.width = Math.round(s.width * s.dpr);
    s.canvas.height = Math.round(s.height * s.dpr);
    this.requestFrame();
  }

  destroy(): void {
    this.state.destroyed = true;
    this.state.physics.stopWorker();
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.resizeObserver.disconnect();
    this.themeObserver.disconnect();
  }
}
