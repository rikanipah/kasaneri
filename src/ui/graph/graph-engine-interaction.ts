/** 力导向图谱的空间网格命中检测、缩放平移与拖拽指针事件绑定。 */
import type { GraphEngineState } from './graph-engine-types';

export function screenToWorld(state: GraphEngineState, clientX: number, clientY: number): [number, number] {
  const rect = state.canvas.getBoundingClientRect();
  const sx = clientX - rect.left;
  const sy = clientY - rect.top;
  return [(sx - state.width * 0.5) / state.zoom + state.camX, (sy - state.height * 0.5) / state.zoom + state.camY];
}

export function rebuildSpatialGrid(state: GraphEngineState): void {
  const n = state.nodes.length;
  state.gridHead.fill(-1);
  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity;
  for (let i = 0; i < n; i++) {
    if (!state.visible[i]) continue;
    if (state.x[i] < minX) minX = state.x[i];
    if (state.x[i] > maxX) maxX = state.x[i];
    if (state.y[i] < minY) minY = state.y[i];
    if (state.y[i] > maxY) maxY = state.y[i];
  }
  if (!Number.isFinite(minX)) {
    state.gridDirty = false;
    return;
  }
  const dim = state.gridDim;
  state.gridMinX = minX;
  state.gridMinY = minY;
  state.gridInvW = (dim - 1) / Math.max(1, maxX - minX);
  state.gridInvH = (dim - 1) / Math.max(1, maxY - minY);
  for (let i = 0; i < n; i++) {
    if (!state.visible[i]) continue;
    const gx = Math.max(0, Math.min(dim - 1, ((state.x[i] - minX) * state.gridInvW) | 0));
    const gy = Math.max(0, Math.min(dim - 1, ((state.y[i] - minY) * state.gridInvH) | 0));
    const cell = gy * dim + gx;
    state.gridNext[i] = state.gridHead[cell];
    state.gridHead[cell] = i;
  }
  state.gridDirty = false;
}

export function hitTestGraph(state: GraphEngineState, clientX: number, clientY: number): number {
  const [wx, wy] = screenToWorld(state, clientX, clientY);
  const pad = 8 / state.zoom;
  const zoomDiv = Math.max(0.5, Math.pow(state.zoom, 0.45));
  let best = -1;
  let bestDistSq = Infinity;
  const n = state.nodes.length;
  if (n > 2000) {
    if (state.gridDirty) rebuildSpatialGrid(state);
    const dim = state.gridDim;
    const cx = Math.max(0, Math.min(dim - 1, ((wx - state.gridMinX) * state.gridInvW) | 0));
    const cy = Math.max(0, Math.min(dim - 1, ((wy - state.gridMinY) * state.gridInvH) | 0));
    for (let gy = Math.max(0, cy - 1); gy <= Math.min(dim - 1, cy + 1); gy++) {
      for (let gx = Math.max(0, cx - 1); gx <= Math.min(dim - 1, cx + 1); gx++) {
        for (let i = state.gridHead[gy * dim + gx]; i !== -1; i = state.gridNext[i]) {
          const dx = wx - state.x[i],
            dy = wy - state.y[i];
          const hitR = state.radius[i] / zoomDiv + pad;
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
    if (!state.visible[i]) continue;
    const dx = wx - state.x[i];
    const dy = wy - state.y[i];
    const hitR = state.radius[i] / zoomDiv + pad;
    const dSq = dx * dx + dy * dy;
    if (dSq <= hitR * hitR && dSq < bestDistSq) {
      bestDistSq = dSq;
      best = i;
    }
  }
  return best;
}

export function bindGraphEvents(state: GraphEngineState): void {
  state.canvas.addEventListener(
    'wheel',
    e => {
      e.preventDefault();
      const [wxBefore, wyBefore] = screenToWorld(state, e.clientX, e.clientY);
      const factor = Math.exp(-e.deltaY * 0.0014);
      state.zoom = Math.max(0.06, Math.min(6, state.zoom * factor));
      const [wxAfter, wyAfter] = screenToWorld(state, e.clientX, e.clientY);
      state.camX += wxBefore - wxAfter;
      state.camY += wyBefore - wyAfter;
      state.requestFrame();
    },
    { passive: false },
  );

  state.canvas.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    state.canvas.setPointerCapture(e.pointerId);
    state.pointerDownX = e.clientX;
    state.pointerDownY = e.clientY;
    state.lastPointerX = e.clientX;
    state.lastPointerY = e.clientY;
    state.moved = false;
    const hit = hitTestGraph(state, e.clientX, e.clientY);
    if (hit !== -1) {
      state.dragIndex = hit;
      state.alpha = Math.max(state.alpha, 0.3);
      state.canvas.style.cursor = 'grabbing';
    } else {
      state.panning = true;
      state.canvas.style.cursor = 'grabbing';
    }
    state.requestFrame();
  });

  state.canvas.addEventListener('pointermove', e => {
    const dx = e.clientX - state.lastPointerX;
    const dy = e.clientY - state.lastPointerY;
    state.lastPointerX = e.clientX;
    state.lastPointerY = e.clientY;
    if (Math.hypot(e.clientX - state.pointerDownX, e.clientY - state.pointerDownY) > 4) state.moved = true;

    if (state.dragIndex !== -1) {
      const [wx, wy] = screenToWorld(state, e.clientX, e.clientY);
      state.x[state.dragIndex] = wx;
      state.y[state.dragIndex] = wy;
      state.vx[state.dragIndex] = 0;
      state.vy[state.dragIndex] = 0;
      state.alpha = Math.max(state.alpha, 0.28);
      state.requestFrame();
      return;
    }
    if (state.panning) {
      state.camX -= dx / state.zoom;
      state.camY -= dy / state.zoom;
      state.requestFrame();
      return;
    }
    const hit = hitTestGraph(state, e.clientX, e.clientY);
    if (hit !== state.hoverIndex) {
      state.hoverIndex = hit;
      state.canvas.style.cursor = hit !== -1 ? 'pointer' : 'grab';
      state.cb.onHover?.(hit !== -1 ? state.nodes[hit] : null);
      state.requestFrame();
    }
  });

  const endPointer = () => {
    if (state.dragIndex !== -1 && !state.moved) {
      state.selectedIndex = state.dragIndex;
      state.cb.onSelect?.(state.nodes[state.dragIndex]);
    } else if (state.panning && !state.moved) {
      state.selectedIndex = -1;
      state.cb.onSelect?.(null);
    }
    state.dragIndex = -1;
    state.panning = false;
    state.canvas.style.cursor = state.hoverIndex !== -1 ? 'pointer' : 'grab';
    state.requestFrame();
  };
  state.canvas.addEventListener('pointerup', endPointer);
  state.canvas.addEventListener('pointercancel', endPointer);

  state.canvas.addEventListener('dblclick', e => {
    const hit = hitTestGraph(state, e.clientX, e.clientY);
    if (hit !== -1) state.cb.onOpen?.(state.nodes[hit]);
  });

  state.canvas.addEventListener('contextmenu', e => {
    e.preventDefault();
    const hit = hitTestGraph(state, e.clientX, e.clientY);
    if (hit !== -1) state.cb.onContextMenu?.(state.nodes[hit], e.clientX, e.clientY);
  });
}
