/** UI 基础共享原子构件子包导出入口。 */
export { createAskDialog, type AskFn } from './ask-dialog';
export { cardChoiceKind, cardChoiceLabel, cardChoiceRow, type CardChoiceKind } from './card-choice';
export {
  positionMenu,
  canGradeTreeReading,
  registerContextMenuArranger,
  showBrowserTrashContext,
  showContextMenu,
  type CardFlags,
  type ContextMenuDeps,
} from './context-menu';
export {
  chooseEnrollmentMemoryDialog,
  resolveEnrollmentMemory,
  type EnrollmentDecision,
  type EnrollmentMemoryChoice,
} from './enroll-choice';
export {
  cardPresentation,
  isDirty,
  type Draft,
  type Presentation,
} from './draft';
export { icon, setIcon, type IconName } from './icons';
export { editImageOcclusion, positionBox } from './image-occlusion';
export { applyMenuTone, markMenuTones, type MenuTone } from './menu-tones';
export { prerequisiteSection } from './prerequisites';
export { renderStudyBar, renderStudyCounts, renderStudyToggles, type StudyAnswer } from './study-controls';
export {
  createUndoStack,
  mergeTextAnchorEdits,
  type TextAnchorEdit,
  type TextPointEdit,
  type UndoEntry,
} from './undo-stack';
