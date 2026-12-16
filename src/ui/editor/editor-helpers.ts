/** 编辑器门面辅助：锚点命中收集与模式扩展，卸下门面行数。 */
import { EditorState, type Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import type { EditorMode } from './core-setup';

/** 从事件目标向上收集 data-anchor-node / data-prerequisite-nodes 命中。 */
export function collectAnchorHits(
  target: EventTarget | null,
  root: HTMLElement | null,
): Array<{ id: string; prerequisite: boolean }> {
  const hits = new Map<string, { id: string; prerequisite: boolean }>();
  for (
    let element = target instanceof HTMLElement ? target : target instanceof Element ? target.parentElement : null;
    element && element !== root;
    element = element.parentElement
  ) {
    const { anchorNode, anchorNodes, prerequisiteNodes } = element.dataset;
    for (const id of [anchorNode, ...(anchorNodes?.split(' ') ?? [])]) {
      if (id) hits.set('anchor:' + id, { id, prerequisite: false });
    }
    for (const id of prerequisiteNodes?.split(' ') ?? []) {
      if (id) hits.set('prerequisite:' + id, { id, prerequisite: true });
    }
  }
  return [...hits.values()];
}

/** 编辑模式扩展：实时/源码可编辑，浏览模式只读。 */
export function editorModeExtensions(
  mode: EditorMode | undefined,
  readOnlyOption: boolean | undefined,
): Extension[] {
  const effective = mode ?? 'live';
  const readOnly = !!readOnlyOption || effective === 'reading';
  return [
    EditorState.readOnly.of(readOnly),
    EditorView.editable.of(!readOnly),
    EditorView.editorAttributes.of({ 'data-editor-mode': effective }),
  ];
}
