/** 力导向图谱的 2D Canvas 视口裁剪绘制、聚焦高亮与 LOD 标签避让。 */
import { FOLDER_PALETTE, KIND_NESTED, KIND_RELATED, type GraphEngineState } from './graph-engine-types';

export function collectGraphFocusData(
  state: GraphEngineState,
  focusIdx: number,
  ensureAdjacency: () => void,
): { neighbors: Set<number>; edges: Array<[number, number]> | null } {
  const neighbors = new Set<number>([focusIdx]);
  const m = state.edgeSrc.length;
  if (m > 2_000_000) {
    const edges: Array<[number, number]> = [];
    const src = state.edgeSrc,
      dst = state.edgeDst,
      kind = state.edgeKind,
      vis = state.edgeVisible;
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
  ensureAdjacency();
  const a0 = state.adjStart[focusIdx],
    a1 = state.adjStart[focusIdx + 1];
  for (let i = a0; i < a1; i++) neighbors.add(state.adjNeighbors[i]);
  return { neighbors, edges: null };
}

export function renderGraphFrame(state: GraphEngineState, ensureAdjacency: () => void): void {
  const ctx = state.ctx;
  const w = state.width,
    h = state.height;
  ctx.setTransform(state.dpr, 0, 0, state.dpr, 0, 0);
  const light = document.documentElement.dataset.theme === 'light';
  ctx.fillStyle = light ? '#ffffff' : '#1c1c1c';
  ctx.fillRect(0, 0, w, h);

  const n = state.nodes.length;
  if (!n) return;

  const halfW = w * 0.5,
    halfH = h * 0.5;
  const z = state.zoom;
  const cx = state.camX,
    cy = state.camY;
  const minWX = cx - (halfW + 40) / z;
  const maxWX = cx + (halfW + 40) / z;
  const minWY = cy - (halfH + 40) / z;
  const maxWY = cy + (halfH + 40) / z;

  const focusIdx = state.hoverIndex !== -1 ? state.hoverIndex : state.selectedIndex;
  let neighbors: Set<number> | null = null;
  let focusEdges: Array<[number, number]> | null = null;
  if (focusIdx !== -1) {
    const focus = collectGraphFocusData(state, focusIdx, ensureAdjacency);
    neighbors = focus.neighbors;
    focusEdges = focus.edges;
  }
  const hasSearch = state.searchMatches.size > 0;

  // 1. Draw edges using pre-partitioned kind slices & LOD cap
  const m = state.edgeSrc.length;
  const edgeStep = z < 0.35 && m > 60000 ? Math.max(1, Math.ceil(m / 45000)) : 1;
  const drawEdgeSlice = (kind: number, color: string, lineWidth: number) => {
    const start = state.kindStart[kind],
      end = state.kindEnd[kind];
    if (start >= end) return;
    ctx.beginPath();
    ctx.strokeStyle = color;
    ctx.lineWidth = lineWidth;
    let hasEdge = false;
    for (let i = start; i < end; i += edgeStep) {
      if (!state.edgeVisible[i]) continue;
      const s = state.edgeSrc[i],
        t = state.edgeDst[i];
      if (focusIdx !== -1 && (s === focusIdx || t === focusIdx)) continue;
      const x1 = state.x[s],
        y1 = state.y[s],
        x2 = state.x[t],
        y2 = state.y[t];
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
      hasEdge = true;
    }
    if (hasEdge) ctx.stroke();
  };

  const dimAlpha = focusIdx !== -1 ? 0.1 : 0.48;
  const baseW = Math.max(1.0, Math.min(2.0, z * 1.15));
  drawEdgeSlice(KIND_NESTED, `rgba(169,219,194,${dimAlpha})`, baseW);
  drawEdgeSlice(KIND_RELATED, `rgba(224,108,90,${dimAlpha})`, baseW);

  // Focus edges via lazy CSR or linear scan for massive edge sets
  if (focusIdx !== -1) {
    const fx = (state.x[focusIdx] - cx) * z + halfW;
    const fy = (state.y[focusIdx] - cy) * z + halfH;
    const focusColors = ['rgba(169,219,194,0.95)', 'rgba(224,108,90,0.95)'];
    const kindOn = [state.opts.showNested, state.opts.showRelated];
    ctx.lineWidth = Math.max(1.6, baseW * 1.5);
    if (focusEdges) {
      for (let k = 0; k < kindOn.length; k++) {
        if (!kindOn[k]) continue;
        ctx.beginPath();
        ctx.strokeStyle = focusColors[k];
        let hasEdge = false;
        for (let i = 0; i < focusEdges.length; i++) {
          const [nb, ek] = focusEdges[i];
          if (ek !== k || !state.visible[nb]) continue;
          const tx = (state.x[nb] - cx) * z + halfW;
          const ty = (state.y[nb] - cy) * z + halfH;
          ctx.moveTo(fx, fy);
          ctx.lineTo(tx, ty);
          hasEdge = true;
        }
        if (hasEdge) ctx.stroke();
      }
    } else {
      const a0 = state.adjStart[focusIdx],
        a1 = state.adjStart[focusIdx + 1];
      for (let k = 0; k < kindOn.length; k++) {
        if (!kindOn[k]) continue;
        ctx.beginPath();
        ctx.strokeStyle = focusColors[k];
        let hasEdge = false;
        for (let i = a0; i < a1; i++) {
          if (state.adjEdgeKind[i] !== k) continue;
          const nb = state.adjNeighbors[i];
          if (!state.visible[nb]) continue;
          const tx = (state.x[nb] - cx) * z + halfW;
          const ty = (state.y[nb] - cy) * z + halfH;
          ctx.moveTo(fx, fy);
          ctx.lineTo(tx, ty);
          hasEdge = true;
        }
        if (hasEdge) ctx.stroke();
      }
    }
  }

  // 2. Draw nodes with screen-space 2x2px occupancy culling & batched rect LOD
  const useLod = n > 10000;
  const gridW = Math.ceil(w / 2) + 1;
  const gridH = Math.ceil(h / 2) + 1;
  if (useLod) {
    if (state.pixelGrid.length < gridW * gridH) state.pixelGrid = new Uint8Array(gridW * gridH);
    else state.pixelGrid.fill(0, 0, gridW * gridH);
  }
  const zoomScale = Math.min(1.8, Math.pow(z, 0.55));
  const order = useLod ? state.degOrder : null;
  for (let k = 0; k < n; k++) {
    const i = order ? order[k] : k;
    if (!state.visible[i]) continue;
    const wx = state.x[i],
      wy = state.y[i];
    if (wx < minWX || wx > maxWX || wy < minWY || wy > maxWY) continue;
    const sx = (wx - cx) * z + halfW;
    const sy = (wy - cy) * z + halfH;
    const sr = Math.max(2.0, state.radius[i] * zoomScale);

    const isFocus = i === focusIdx;
    const isNeighbor = neighbors ? neighbors.has(i) : true;
    const isMatch = hasSearch && state.searchMatches.has(i);
    const dimmed = (neighbors && !isNeighbor) || (hasSearch && !isMatch && !isFocus);

    if (useLod && !isFocus && !isMatch && i !== state.centerIndex && sr < 4.5) {
      const gx = (sx * 0.5) | 0,
        gy = (sy * 0.5) | 0;
      if (gx >= 0 && gx < gridW && gy >= 0 && gy < gridH) {
        const cell = gy * gridW + gx;
        if (state.pixelGrid[cell]) continue;
        state.pixelGrid[cell] = 1;
      }
    }

    const baseColor = state.opts.colorByFolder ? FOLDER_PALETTE[state.nodeColorIdx[i]] : '#a9dbc2';
    ctx.globalAlpha = dimmed ? 0.14 : 1;
    ctx.fillStyle = isFocus ? (light ? '#365b83' : '#ffffff') : baseColor;
    if (useLod && sr < 2.8) {
      ctx.fillRect(sx - sr, sy - sr, sr * 2, sr * 2);
    } else {
      ctx.beginPath();
      ctx.arc(sx, sy, Math.max(3.8, sr), 0, Math.PI * 2);
      ctx.fill();
    }

    if (isFocus || i === state.centerIndex || isMatch) {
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
      if (!state.visible[idx]) return;
      const wx = state.x[idx],
        wy = state.y[idx];
      if (wx < minWX || wx > maxWX || wy < minWY || wy > maxWY) return;
      const sx = (wx - cx) * z + halfW;
      const sy = (wy - cy) * z + halfH;
      const sr = Math.max(3.8, state.radius[idx] * Math.min(1.8, Math.pow(z, 0.55)));
      const raw = state.nodes[idx].title || state.nodes[idx].id;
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
      const isHot = idx === focusIdx || (neighbors && neighbors.has(idx)) || state.searchMatches.has(idx);
      const alpha = isHot ? 0.96 : 0.78 * labelFade;
      if (alpha <= 0.04) return;
      ctx.fillStyle = light
        ? 'rgba(36,41,47,' + alpha + ')'
        : isHot
          ? `rgba(244,244,244,${alpha})`
          : `rgba(218,218,218,${alpha})`;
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
      for (const idx of state.searchMatches) {
        if (drawn < maxLabels) tryDrawLabel(idx, false);
      }
    }
    if (!neighbors && !hasSearch) {
      for (let k = 0; k < state.degOrder.length && drawn < maxLabels; k++) {
        tryDrawLabel(state.degOrder[k], false);
      }
    }
  }
}
