/** 编辑器子包统一出口：收敛编辑器门面、标题大纲、公式渲染与区间工具。 */
export { ReadingEditor } from './reading-editor';
export { toggleWrap } from './toggle-wrap';
export type { AttachmentTarget, EditorMode, EditorOptions } from './reading-editor';
export { mountHeadingOutline } from './headings';
export { latexMarkdownExtension, renderFormula, renderer } from './markdown-ext';
export { getDocScanCache, mergeIntervals, shouldUseFastSyntaxMode, unhydratedGaps } from './decorations';
export { IntervalSet } from './decorations/fast-scan';
export { buildMathHighlight, getPlacedMaxSpan } from './decorations/anchor-decorations';
