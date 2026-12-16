/** 装饰子包聚合出口：类型、编辑辅助与块级/行内/状态机模块再导出。 */
export * from './decoration-input';
export type { PlacedAnchor } from './anchor-decorations';

export {
  getDocScanCache,
  hasGiantPipeTable,
  mergeIntervals,
  shouldUseFastSyntaxMode,
  unhydratedGaps,
  type DocScanCache,
} from './fast-scan';
export { collectPlacedAnchors } from './anchor-decorations';
export { blockMathPattern, collectBlockRanges } from './block-decorations';
export {
  buildBlockDecorations,
  updateBlockDecorations,
  createBlockDecorationState,
  updateBlockDecorationState,
  type BlockDecorationState,
} from './block-state';
export { buildViewportDecorations } from './inline-decorations';
