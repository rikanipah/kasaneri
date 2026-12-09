/** 力导向图谱物理求解器：无 GC Barnes-Hut 四叉树分步迭代与内联 Worker 卸载。 */

export interface PhysicsStepOptions {
  repel: number;
  linkDist: number;
  centerPull: number;
}

export interface GraphPhysicsBuffers {
  nodeCount: number;
  x: Float32Array;
  y: Float32Array;
  vx: Float32Array;
  vy: Float32Array;
  activeIdx: Int32Array;
  edgeSrc: Int32Array;
  edgeDst: Int32Array;
  edgeVisible: Uint8Array;
  centerIndex: number;
  dragIndex: number;
  alpha: number;
  opts: PhysicsStepOptions;
}

export class GraphPhysicsSolver {
  private qCap = 0;
  private qCount = 0;
  private qx = new Float32Array(0);
  private qy = new Float32Array(0);
  private qHalf = new Float32Array(0);
  private qMass = new Float32Array(0);
  private qCx = new Float32Array(0);
  private qCy = new Float32Array(0);
  private qBody = new Int32Array(0);
  private qChild = new Int32Array(0);
  private bhStack = new Int32Array(256);
  private qRoot = 0;
  private stepTick = 0;
  private quadDirty = true;

  private physicsWorker: Worker | null = null;
  private physicsWorkerUrl: string | null = null;
  private workerBusy = false;

  reset(): void {
    this.stopWorker();
    this.stepTick = 0;
    this.quadDirty = true;
  }

  markQuadDirty(): void {
    this.quadDirty = true;
  }

  hasWorker(): boolean {
    return this.physicsWorker !== null;
  }

  ensurePool(cap: number): void {
    if (cap <= this.qCap) return;
    this.qCap = cap;
    this.qx = new Float32Array(cap);
    this.qy = new Float32Array(cap);
    this.qHalf = new Float32Array(cap);
    this.qMass = new Float32Array(cap);
    this.qCx = new Float32Array(cap);
    this.qCy = new Float32Array(cap);
    this.qBody = new Int32Array(cap);
    this.qChild = new Int32Array(cap * 4);
  }

  private allocCell(cx: number, cy: number, half: number): number {
    if (this.qCount >= this.qCap) {
      const next = this.qCap * 2;
      const growF = (a: Float32Array) => {
        const b = new Float32Array(next);
        b.set(a);
        return b;
      };
      const growI = (a: Int32Array, mul = 1) => {
        const b = new Int32Array(next * mul);
        b.set(a);
        return b;
      };
      this.qx = growF(this.qx);
      this.qy = growF(this.qy);
      this.qHalf = growF(this.qHalf);
      this.qMass = growF(this.qMass);
      this.qCx = growF(this.qCx);
      this.qCy = growF(this.qCy);
      this.qBody = growI(this.qBody);
      this.qChild = growI(this.qChild, 4);
      this.qCap = next;
    }
    const id = this.qCount++;
    this.qx[id] = cx;
    this.qy[id] = cy;
    this.qHalf[id] = half;
    this.qMass[id] = 0;
    this.qCx[id] = 0;
    this.qCy[id] = 0;
    this.qBody[id] = -1;
    const base = id * 4;
    this.qChild[base] = -1;
    this.qChild[base + 1] = -1;
    this.qChild[base + 2] = -1;
    this.qChild[base + 3] = -1;
    return id;
  }

  private insertQuad(x: Float32Array, y: Float32Array, cell: number, body: number, depth = 0): void {
    const bx = x[body],
      by = y[body];
    if (this.qMass[cell] === 0) {
      this.qBody[cell] = body;
      this.qMass[cell] = 1;
      this.qCx[cell] = bx;
      this.qCy[cell] = by;
      return;
    }
    const m = this.qMass[cell];
    this.qCx[cell] = (this.qCx[cell] * m + bx) / (m + 1);
    this.qCy[cell] = (this.qCy[cell] * m + by) / (m + 1);
    this.qMass[cell] = m + 1;

    if (depth >= 24 || this.qHalf[cell] < 0.5) return;

    const existing = this.qBody[cell];
    if (existing !== -1) {
      this.qBody[cell] = -1;
      this.insertIntoChild(x, y, cell, existing, depth + 1);
    }
    this.insertIntoChild(x, y, cell, body, depth + 1);
  }

  private insertIntoChild(x: Float32Array, y: Float32Array, cell: number, body: number, depth: number): void {
    const cx = this.qx[cell],
      cy = this.qy[cell],
      half = this.qHalf[cell] * 0.5;
    const q = (x[body] >= cx ? 1 : 0) | (y[body] >= cy ? 2 : 0);
    const slot = cell * 4 + q;
    let child = this.qChild[slot];
    if (child === -1) {
      child = this.allocCell(cx + (q & 1 ? half : -half), cy + (q & 2 ? half : -half), half);
      this.qChild[slot] = child;
    }
    this.insertQuad(x, y, child, body, depth);
  }

  stepSync(buf: GraphPhysicsBuffers): { nextAlpha: number; moved: boolean } {
    const { x, y, vx, vy, activeIdx: active, edgeSrc, edgeDst, edgeVisible, dragIndex, opts } = buf;
    let alpha = buf.alpha;
    const actLen = active.length;
    if (actLen === 0 || alpha < 0.002) return { nextAlpha: alpha, moved: false };

    const stride = actLen > 16000 ? Math.ceil(actLen / 16000) : 1;
    const phase = this.stepTick % stride;
    this.stepTick++;

    if (phase === 0 || this.quadDirty) {
      this.quadDirty = false;
      const sampleStep = actLen > 40000 ? Math.ceil(actLen / 40000) : 1;
      let minX = Infinity,
        maxX = -Infinity,
        minY = Infinity,
        maxY = -Infinity;
      for (let k = 0; k < actLen; k += sampleStep) {
        const i = active[k];
        if (x[i] < minX) minX = x[i];
        if (x[i] > maxX) maxX = x[i];
        if (y[i] < minY) minY = y[i];
        if (y[i] > maxY) maxY = y[i];
      }
      this.qCount = 0;
      const half = Math.max(50, Math.max(maxX - minX, maxY - minY) * 0.55);
      this.qRoot = this.allocCell((minX + maxX) * 0.5, (minY + maxY) * 0.5, half);
      for (let k = 0; k < actLen; k += sampleStep) {
        this.insertQuad(x, y, this.qRoot, active[k]);
      }
    }

    const sampleBoost = actLen > 40000 ? Math.ceil(actLen / 40000) : 1;
    const repel = opts.repel * alpha * sampleBoost;
    const thetaSq = actLen > 100000 ? 2.25 : actLen > 20000 ? 1.44 : 0.81;
    const pull = opts.centerPull * alpha;
    const stack = this.bhStack;
    const root = this.qRoot;
    for (let k = phase; k < actLen; k += stride) {
      const i = active[k];
      if (i === dragIndex) continue;
      const xi = x[i],
        yi = y[i];
      let fx = 0,
        fy = 0;
      let sp = 0;
      stack[sp++] = root;
      while (sp > 0) {
        const cell = stack[--sp];
        const mass = this.qMass[cell];
        if (mass === 0) continue;
        const body = this.qBody[cell];
        if (body === i) continue;
        const dx = xi - this.qCx[cell];
        const dy = yi - this.qCy[cell];
        const distSq = dx * dx + dy * dy + 16;
        const size = this.qHalf[cell] * 2;
        if (body !== -1 || size * size < thetaSq * distSq) {
          const force = (repel * mass) / distSq;
          fx += dx * force;
          fy += dy * force;
        } else {
          const base = cell * 4;
          for (let q = 0; q < 4; q++) {
            const ch = this.qChild[base + q];
            if (ch !== -1 && sp < 256) stack[sp++] = ch;
          }
        }
      }
      fx -= xi * pull;
      fy -= yi * pull;
      vx[i] = (vx[i] + fx) * 0.68;
      vy[i] = (vy[i] + fy) * 0.68;
    }

    const targetDist = opts.linkDist;
    const m = edgeSrc.length;
    const edgeStride = m > 60000 ? Math.ceil(m / 60000) : 1;
    const edgePhase = (this.stepTick - 1) % edgeStride;
    const springK = 0.14 * alpha * Math.min(3, edgeStride);
    for (let i = edgePhase; i < m; i += edgeStride) {
      if (!edgeVisible[i]) continue;
      const s = edgeSrc[i],
        t = edgeDst[i];
      const dx = x[t] - x[s];
      const dy = y[t] - y[s];
      const dist = Math.sqrt(dx * dx + dy * dy) || 0.01;
      const pullForce = ((dist - targetDist) / dist) * springK;
      const px = dx * pullForce,
        py = dy * pullForce;
      if (s !== dragIndex) {
        vx[s] += px;
        vy[s] += py;
      }
      if (t !== dragIndex) {
        vx[t] -= px;
        vy[t] -= py;
      }
    }

    const maxV = 40;
    for (let k = phase; k < actLen; k += stride) {
      const i = active[k];
      if (i === dragIndex) continue;
      let vxi = vx[i],
        vyi = vy[i];
      if (vxi > maxV) vxi = maxV;
      else if (vxi < -maxV) vxi = -maxV;
      if (vyi > maxV) vyi = maxV;
      else if (vyi < -maxV) vyi = -maxV;
      x[i] += vxi;
      y[i] += vyi;
    }

    if (phase === stride - 1) {
      alpha *= 0.982;
      if (alpha < 0.002) alpha = 0;
    }
    return { nextAlpha: alpha, moved: true };
  }

  startWorkerIfSupported(
    buf: GraphPhysicsBuffers,
    isDestroyed: () => boolean,
    onFrame: (x: Float32Array, y: Float32Array, alpha: number) => void,
    onDone: () => void,
  ): void {
    if (buf.nodeCount < 20_000 || buf.activeIdx.length === 0) return;
    if (
      typeof Worker === 'undefined' ||
      typeof Blob === 'undefined' ||
      typeof URL === 'undefined' ||
      typeof URL.createObjectURL !== 'function'
    )
      return;
    try {
      const code = `
        let x, y, vx, vy, active, edgeSrc, edgeDst, edgeVisible, centerIndex = -1;
        let opts = { repel: 420, linkDist: 86, centerPull: 0.035 };
        let alpha = 1;
        self.onmessage = (e) => {
          const msg = e.data;
          if (msg.type === 'init') {
            x = msg.x; y = msg.y; vx = msg.vx; vy = msg.vy;
            active = msg.active; edgeSrc = msg.edgeSrc; edgeDst = msg.edgeDst; edgeVisible = msg.edgeVisible;
            centerIndex = msg.centerIndex; opts = msg.opts; alpha = msg.alpha;
            return;
          }
          if (msg.type === 'step') {
            if (!x || !active || !active.length || alpha <= 0) {
              self.postMessage({ type: 'done', alpha: 0 });
              return;
            }
            alpha = msg.alpha;
            const actLen = active.length;
            const dragIndex = msg.dragIndex;
            if (dragIndex >= 0 && dragIndex < x.length) {
              x[dragIndex] = msg.dragX; y[dragIndex] = msg.dragY;
              vx[dragIndex] = 0; vy[dragIndex] = 0;
            }
            const damping = 0.78;
            const centerPull = opts.centerPull * alpha;
            for (let k = 0; k < actLen; k++) {
              const i = active[k];
              if (i === dragIndex) continue;
              const pull = i === centerIndex ? centerPull * 3.5 : centerPull;
              vx[i] = vx[i] * damping - x[i] * pull;
              vy[i] = vy[i] * damping - y[i] * pull;
            }
            const m = edgeSrc.length;
            const targetDist = opts.linkDist;
            const springK = 0.055 * alpha;
            for (let i = 0; i < m; i++) {
              if (!edgeVisible[i]) continue;
              const s = edgeSrc[i], t = edgeDst[i];
              let dx = x[t] - x[s], dy = y[t] - y[s];
              let dist = Math.sqrt(dx * dx + dy * dy) || 0.001;
              const f = (dist - targetDist) * springK;
              const fx = (dx / dist) * f, fy = (dy / dist) * f;
              if (s !== dragIndex) { vx[s] += fx; vy[s] += fy; }
              if (t !== dragIndex) { vx[t] -= fx; vy[t] -= fy; }
            }
            const maxV = 40;
            for (let k = 0; k < actLen; k++) {
              const i = active[k];
              if (i === dragIndex) continue;
              let vxi = vx[i], vyi = vy[i];
              if (vxi > maxV) vxi = maxV; else if (vxi < -maxV) vxi = -maxV;
              if (vyi > maxV) vyi = maxV; else if (vyi < -maxV) vyi = -maxV;
              x[i] += vxi; y[i] += vyi;
            }
            alpha *= 0.982;
            if (alpha < 0.002) alpha = 0;
            const outX = new Float32Array(x);
            const outY = new Float32Array(y);
            self.postMessage({ type: 'frame', x: outX, y: outY, alpha }, [outX.buffer, outY.buffer]);
          }
        };
      `;
      const blob = new Blob([code], { type: 'application/javascript' });
      const url = URL.createObjectURL(blob);
      const worker = new Worker(url);
      this.physicsWorkerUrl = url;
      this.physicsWorker = worker;
      this.workerBusy = false;
      worker.onmessage = (e: MessageEvent) => {
        if (isDestroyed() || this.physicsWorker !== worker) return;
        this.workerBusy = false;
        const msg = e.data;
        if (msg.type === 'frame') onFrame(msg.x, msg.y, msg.alpha);
        else if (msg.type === 'done') onDone();
      };
      worker.postMessage({
        type: 'init',
        x: new Float32Array(buf.x),
        y: new Float32Array(buf.y),
        vx: new Float32Array(buf.vx),
        vy: new Float32Array(buf.vy),
        active: new Int32Array(buf.activeIdx),
        edgeSrc: new Int32Array(buf.edgeSrc),
        edgeDst: new Int32Array(buf.edgeDst),
        edgeVisible: new Uint8Array(buf.edgeVisible),
        centerIndex: buf.centerIndex,
        opts: { repel: buf.opts.repel, linkDist: buf.opts.linkDist, centerPull: buf.opts.centerPull },
        alpha: buf.alpha,
      });
    } catch {
      this.stopWorker();
    }
  }

  requestWorkerStep(alpha: number, dragIndex: number, dragX: number, dragY: number): void {
    if (!this.physicsWorker || this.workerBusy) return;
    this.workerBusy = true;
    this.physicsWorker.postMessage({ type: 'step', alpha, dragIndex, dragX, dragY });
  }

  stopWorker(): void {
    if (this.physicsWorker) {
      this.physicsWorker.terminate();
      this.physicsWorker = null;
    }
    if (this.physicsWorkerUrl) {
      try {
        URL.revokeObjectURL(this.physicsWorkerUrl);
      } catch {}
      this.physicsWorkerUrl = null;
    }
    this.workerBusy = false;
  }
}
