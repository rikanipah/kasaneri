/** 编辑器子包统一出口：收敛编辑器门面、标题大纲、公式渲染与区间工具。 */
export { ReadingEditor } from './reading-editor';
export { hasPendingEditorInput, holdEditorWrites } from './write-hold';
export { appendClipboardMenu, appendTextStyleMenu } from './text-style-menu';
export { toggleWrap } from './toggle-wrap';
export { toggleCellInline } from './widgets';
export type { AttachmentTarget, EditorMode, EditorOptions } from './reading-editor';
export { mountHeadingOutline } from './headings';
export { latexMarkdownExtension, renderFormula, renderer } from './markdown-ext';
export { getDocScanCache, mergeIntervals, shouldUseFastSyntaxMode, unhydratedGaps } from './decorations';
export { IntervalSet } from './decorations/fast-scan';
export { buildMathHighlight, getPlacedMaxSpan } from './decorations/anchor-decorations';
export { attachmentField, setAttachmentObjects } from './attachments';
export { copyEditorObjects, insertDocumentIntoEditor, pasteEditorObjects } from './clipboard-dnd';
export { clipboardAttachmentType } from './core-setup';
export {
  addReadingPoint,
  addReadingPointEffect,
  clearReadingPointFlash,
  defaultReadingPointName,
  flashReadingPointEffect,
  flashingReadingPointId,
  isReadingPointVisible,
  listReadingPoints,
  locateReadingPoint,
  readingPointExtension,
  readingPointField,
  removeReadingPoint,
  removeReadingPointEffect,
  renameReadingPoint,
  renameReadingPointEffect,
  restoreReadingPointsEffect,
  setReadingPointVisibility,
  setReadingPointVisibilityEffect,
  visibleReadingPoints,
} from './reading-points';
export type {
  AddReadingPointOptions,
  ReadingPointLayerState,
  ReadingPointMark,
  ReadingPointTarget,
} from './reading-points';
export { buildReadingPointDecorations } from './reading-points';
export {
  MAX_STORED_READING_POINT_NAME,
  MAX_STORED_READING_POINT_RANGES,
  MAX_STORED_READING_POINTS,
  READING_POINTS_SETTING_PREFIX,
  normalizeReadingPointSection,
  normalizeStoredReadingPoints,
  readingPointsForSection,
  readingPointsSettingKey,
  serializeReadingPoints,
} from './reading-point-store';
export type { ReadingPointSection, StoredReadingPoint } from './reading-point-store';
export {
  DEFAULT_READING_POINT_FLASH_MS,
  OUTLINE_MODES,
  OutlineReadingPointController,
  createOutlineTarget,
  normalizeOutlineMode,
  outlineFlashScheduler,
  outlineReadingPointItems,
} from './outline-reading-points';
export type {
  OutlineFlashScheduler,
  OutlineMode,
  OutlineReadingPointItem,
  OutlineReadingPointTarget,
} from './outline-reading-points';
