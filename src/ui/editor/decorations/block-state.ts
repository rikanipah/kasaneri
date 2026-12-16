/** 块级装饰水合状态机：全量重建 / 增量映射 / 间隙水合。 */
import { type Transaction } from '@codemirror/state';
import { Decoration, type DecorationSet } from '@codemirror/view';
import {
  type EditorDecorationInput,
  BLOCK_HYDRATE_INITIAL,
  BLOCK_HYDRATE_THRESHOLD,
  hydrateBlocksEffect,
} from './decoration-input';
import { collectBlockRanges } from './block-decorations';
import { alignBlockWindowEnd, expandToBlockBoundary, mergeIntervals, unhydratedGaps } from './fast-scan';

export interface BlockDecorationState {
  decos: DecorationSet;
  hydrated: Array<[number, number]>;
  totalLen: number;
}

/** 初始状态：文档不超过阈值一次性全量，否则首窗水合。 */
export function createBlockDecorationState(input: EditorDecorationInput): BlockDecorationState {
  const doc = input.state.doc;
  const totalLen = doc.length;
  if (totalLen <= BLOCK_HYDRATE_THRESHOLD) {
    return {
      decos: Decoration.set(collectBlockRanges(input, 0, totalLen), true),
      hydrated: totalLen > 0 ? [[0, totalLen]] : [],
      totalLen,
    };
  }
  const initEnd = alignBlockWindowEnd(doc, BLOCK_HYDRATE_INITIAL);
  return {
    decos: Decoration.set(collectBlockRanges(input, 0, initEnd), true),
    hydrated: initEnd > 0 ? [[0, initEnd]] : [],
    totalLen,
  };
}

/** 事务后状态更新：结构变化全量重建，文档变化增量映射 + 脏窗口局部重建。 */
export function updateBlockDecorationState(
  old: BlockDecorationState,
  tr: Transaction,
  input: EditorDecorationInput,
  forceFull: boolean,
): BlockDecorationState {
  const state = tr.state;
  const totalLen = state.doc.length;
  if (forceFull) {
    return createBlockDecorationState(input);
  }
  let decos = old.decos;
  let hydrated = tr.docChanged
    ? mergeIntervals(
        old.hydrated.map(([a, b]) => [tr.changes.mapPos(a, -1), tr.changes.mapPos(b, 1)] as [number, number]),
      )
    : old.hydrated;

  for (const effect of tr.effects) {
    if (effect.is(hydrateBlocksEffect)) {
      const value = effect.value as { from: number; to: number };
      const reqFrom = Math.max(0, Math.min(totalLen, value.from));
      const reqTo = Math.max(reqFrom, Math.min(totalLen, value.to));
      const gaps = unhydratedGaps(hydrated, reqFrom, reqTo);
      for (const [gFrom, gTo] of gaps) {
        const [wFrom, wTo] = expandToBlockBoundary(state.doc, gFrom, gTo);
        if (wTo > wFrom) {
          const local = collectBlockRanges(input, wFrom, wTo);
          decos = decos.update({ filter: (f, t) => !(f < wTo && t > wFrom), add: local, sort: true });
          hydrated = mergeIntervals([...hydrated, [wFrom, wTo]]);
        }
      }
    }
  }

  if (!tr.docChanged && !tr.selection) {
    return { decos, hydrated, totalLen };
  }
  if (totalLen <= 50_000) {
    return { decos: buildBlockDecorations(input), hydrated: totalLen > 0 ? [[0, totalLen]] : [], totalLen };
  }
  if (tr.docChanged) {
    let dirtyFrom = totalLen,
      dirtyTo = 0;
    tr.changes.iterChangedRanges((_fA, _tA, fB, tB) => {
      if (fB < dirtyFrom) dirtyFrom = fB;
      if (tB > dirtyTo) dirtyTo = tB;
    });
    const mapped = decos.map(tr.changes);
    if (dirtyFrom > dirtyTo) return { decos: mapped, hydrated, totalLen };
    const [winFrom, winTo] = expandToBlockBoundary(state.doc, dirtyFrom, dirtyTo);
    if (winTo - winFrom > 200_000) return createBlockDecorationState(input);
    const local = collectBlockRanges(input, winFrom, winTo);
    return {
      decos: mapped.update({ filter: (f, t) => !(f < winTo && t > winFrom), add: local, sort: true }),
      hydrated: mergeIntervals([...hydrated, [winFrom, winTo]]),
      totalLen,
    };
  }
  const nextDecos = updateBlockDecorations(decos, tr, input, false);
  return { decos: nextDecos, hydrated, totalLen };
}

/** 块级装饰集构建（小文档全量）。 */
export function buildBlockDecorations(input: EditorDecorationInput): DecorationSet {
  return Decoration.set(collectBlockRanges(input, 0, input.state.doc.length), true);
}

/** 块级装饰集增量更新：选区触及块或文档变化时局部重建。 */
export function updateBlockDecorations(
  old: DecorationSet,
  tr: Transaction,
  input: EditorDecorationInput,
  forceFull: boolean,
): DecorationSet {
  const state = tr.state;
  if (forceFull || state.doc.length <= 50_000) {
    return buildBlockDecorations(input);
  }
  if (!tr.docChanged) {
    const prevSel = tr.startState.selection.main;
    const nextSel = state.selection.main;
    const touchesBlock = (selFrom: number, selTo: number) => {
      const lStart = state.doc.lineAt(Math.max(0, selFrom)).from;
      const lEnd = state.doc.lineAt(Math.min(state.doc.length, selTo)).to;
      let hit = false;
      old.between(lStart, lEnd, () => {
        hit = true;
        return false;
      });
      if (hit) return true;
      const seg = state.doc.sliceString(lStart, lEnd);
      return (
        seg.includes('<table data-kn-table=') ||
        seg.includes('$$') ||
        seg.includes('\\[') ||
        seg.includes('[!') ||
        /^[ \t]*\|/m.test(seg)
      );
    };
    if (!touchesBlock(prevSel.from, prevSel.to) && !touchesBlock(nextSel.from, nextSel.to)) {
      return old;
    }
    const [aFrom, aTo] = expandToBlockBoundary(state.doc, prevSel.from, prevSel.to);
    const [bFrom, bTo] = expandToBlockBoundary(state.doc, nextSel.from, nextSel.to);
    const winFrom = Math.min(aFrom, bFrom),
      winTo = Math.max(aTo, bTo);
    if (winTo - winFrom > 120_000) return buildBlockDecorations(input);
    const local = collectBlockRanges(input, winFrom, winTo);
    return old.update({ filter: (f, t) => !(f < winTo && t > winFrom), add: local, sort: true });
  }

  let dirtyFrom = state.doc.length,
    dirtyTo = 0;
  tr.changes.iterChangedRanges((_fA, _tA, fB, tB) => {
    if (fB < dirtyFrom) dirtyFrom = fB;
    if (tB > dirtyTo) dirtyTo = tB;
  });
  const mapped = old.map(tr.changes);
  if (dirtyFrom > dirtyTo) return mapped;
  const [winFrom, winTo] = expandToBlockBoundary(state.doc, dirtyFrom, dirtyTo);
  if (winTo - winFrom > 200_000) return buildBlockDecorations(input);
  const local = collectBlockRanges(input, winFrom, winTo);
  return mapped.update({ filter: (f, t) => !(f < winTo && t > winFrom), add: local, sort: true });
}
