/** 编辑器门面阅读点动作委托：显隐同步、显式新增/重命名/删除、定位滚动与闪烁清理。 */
import { EditorView } from '@codemirror/view';
import {
  addReadingPoint,
  clearReadingPointFlash,
  isReadingPointVisible,
  locateReadingPoint,
  readingPointField,
  removeReadingPoint,
  renameReadingPoint,
  setReadingPointVisibility,
  type AddReadingPointOptions,
  type ReadingPointMark,
} from './reading-points';

/** 让阅读点图层显隐与三区高亮开关的 readingPoint 键保持一致。 */
export function syncEditorReadingPointVisibility(view: EditorView, visible: boolean | undefined): void {
  if (typeof visible !== 'boolean' || !view.state.field(readingPointField, false)) return;
  if (isReadingPointVisible(view.state) !== visible) setReadingPointVisibility(view, visible);
}

export function addEditorReadingPoint(view: EditorView, options: AddReadingPointOptions = {}): ReadingPointMark | null {
  const mark = addReadingPoint(view, options);
  if (mark) view.focus();
  return mark;
}

export function renameEditorReadingPoint(view: EditorView, id: string, name: string): boolean {
  return renameReadingPoint(view, id, name.trim());
}

export function removeEditorReadingPoint(view: EditorView, id: string): boolean {
  return removeReadingPoint(view, id);
}

/** 定位到阅读点并临时突出显示，同时滚动到可见位置；隐藏态下不改写用户显隐开关。 */
export function locateEditorReadingPoint(view: EditorView, id: string): ReadingPointMark | null {
  const mark = locateReadingPoint(view, id);
  if (!mark || !mark.ranges.length) return null;
  view.dispatch({ effects: EditorView.scrollIntoView(mark.ranges[0].start, { y: 'center' }) });
  view.focus();
  return mark;
}

export function clearEditorReadingPointFlash(view: EditorView): boolean {
  return clearReadingPointFlash(view);
}
