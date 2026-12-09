/** 编辑器配置类型、CodeMirror 状态字段、语法高亮与缩进命令。 */
import { countColumn, EditorSelection, StateEffect, StateField } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { insertNewlineKeepIndent } from '@codemirror/commands';
import { HighlightStyle, indentUnit, syntaxTree } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import type { AttachmentDocument } from '../core/attachment-document';
import type { Anchor, Asset, HighlightVisibility } from '../core/model';
import type { TextAnchorEdit } from './undo-stack';
import type { AttachmentTarget } from './editor-widgets';

export type EditorMode = 'live' | 'source' | 'reading';

export interface EditorOptions {
  value: string;
  document?: AttachmentDocument;
  label: string;
  section: 'question' | 'answer';
  anchors: Anchor[];
  highlights?: Partial<HighlightVisibility>;
  textOnlyCursor?: boolean;
  readOnly?: boolean;
  mode?: EditorMode;
  snapshot?: any;
  onStructureChange?: () => void;
  onChange: (
    value: string,
    typing: boolean,
    document: AttachmentDocument,
    composition?: string,
    anchors?: TextAnchorEdit[],
  ) => void;
  audioAutoplay?: boolean;
  onNavigate: (id: string) => void;
  onNavigateChoice?: (ids: string[], at: { x: number; y: number }, types: Record<string, string>) => void;
  onInsertMenu: (event: MouseEvent, attachment: () => void, fileLink: () => void) => void;
  onAnchorContext?: (
    event: MouseEvent,
    ids: Array<{ id: string; prerequisite: boolean }>,
    section: EditorOptions['section'],
  ) => void;
  onSelectionContext?: (event: MouseEvent, section: EditorOptions['section'], from: number, to: number) => void;
  onSelectionDrag?: (event: {
    section: EditorOptions['section'];
    from: number;
    to: number;
    x: number;
    y: number;
    phase: 'move' | 'drop' | 'end';
  }) => boolean;
  onImageContext?: (event: MouseEvent, attachment: AttachmentTarget) => void;
  onAttachments: (files: File[]) => Promise<Asset[]>;
  onError: (message: string) => void;
}

export const redraw = StateEffect.define<void>();
export const focusChanged = StateEffect.define<boolean>();
export const focusedField = StateField.define<boolean>({
  create: () => false,
  update: (value, tr) => {
    for (const effect of tr.effects) if (effect.is(focusChanged)) value = effect.value;
    return value;
  },
});
export const escapeFormula = StateEffect.define<number | null>();
export const escapedFormulaField = StateField.define<number | null>({
  create: () => null,
  update: (value, tr) => {
    for (const effect of tr.effects) if (effect.is(escapeFormula)) return effect.value;
    if (tr.docChanged || (tr.selection && !tr.isUserEvent('select.formula'))) return null;
    return value;
  },
});

export const clipboardAttachmentType = 'application/x-kasaneri-attachments';

export const highlighting = HighlightStyle.define([
  { tag: tags.heading1, fontSize: '1.8em', fontWeight: '700' },
  { tag: tags.heading2, fontSize: '1.5em', fontWeight: '650' },
  { tag: tags.heading3, fontSize: '1.25em', fontWeight: '650' },
  { tag: tags.heading, fontWeight: '650' },
  { tag: tags.strong, fontWeight: '700' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.strikethrough, textDecoration: 'line-through' },
  { tag: tags.link, color: 'var(--markdown-link)', textDecoration: 'underline' },
  { tag: tags.monospace, fontFamily: 'var(--font-monospace)', color: 'var(--text-normal)' },
  { tag: tags.quote, color: 'var(--text-muted)' },
  { tag: tags.processingInstruction, color: 'var(--text-faint)' },
]);

export const highlightDelimiter = { resolve: 'Highlight', mark: 'HighlightMark' };
export const singleStrikeDelimiter = { resolve: 'Strikethrough', mark: 'StrikethroughMark' };

export function continueIndentedParagraph(view: EditorView): boolean {
  const { state } = view,
    { main } = state.selection;
  if (state.readOnly || !main.empty || !/^[ \t]/.test(state.doc.lineAt(main.head).text)) return false;
  for (let node = syntaxTree(state).resolveInner(main.head, -1); node.parent; node = node.parent) {
    if (/^(FencedCode|ListItem|Blockquote|Table|HTMLBlock)$/.test(node.name)) return false;
  }
  return insertNewlineKeepIndent(view);
}

export function changeIndentation(view: EditorView, outdent = false): boolean {
  const { state } = view;
  if (state.readOnly) return false;
  const width = state.facet(indentUnit).length;
  const update = state.changeByRange(range => {
    const first = state.doc.lineAt(range.from),
      last = state.doc.lineAt(range.to);
    const endLine = last.number - (first.number < last.number && range.to === last.from ? 1 : 0);
    const edits: Array<{ from: number; to: number; insert: string }> = [];
    for (let number = first.number; number <= endLine; number++) {
      const line = state.doc.line(number);
      const indent = /^[ \t]*/.exec(line.text)![0];
      const column = countColumn(indent, state.tabSize);
      const target = outdent ? Math.max(0, column - (column % width || width)) : column + width - (column % width);
      let keep = 0,
        keptColumn = 0;
      while (keep < indent.length) {
        const next = keptColumn + (indent[keep] === '\t' ? state.tabSize - (keptColumn % state.tabSize) : 1);
        if (next > target) break;
        keptColumn = next;
        keep++;
      }
      if (keep !== indent.length || keptColumn !== target)
        edits.push({
          from: line.from + keep,
          to: line.from + indent.length,
          insert: ' '.repeat(target - keptColumn),
        });
    }
    const changes = state.changes(edits);
    if (range.empty) return { changes, range: EditorSelection.cursor(changes.mapPos(range.head, 1)) };
    const from = changes.mapPos(range.from, -1),
      to = changes.mapPos(range.to, 1);
    return {
      changes,
      range: range.anchor <= range.head ? EditorSelection.range(from, to) : EditorSelection.range(to, from),
    };
  });
  view.dispatch({ ...update, userEvent: outdent ? 'delete.dedent' : 'input.indent', scrollIntoView: true });
  return true;
}
