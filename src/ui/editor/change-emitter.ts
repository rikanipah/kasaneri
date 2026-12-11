/** 视图更新监听：公式选区重绘、语法降级迟滞与变更防抖派发。 */
import type { ViewUpdate } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import { attachmentField } from './attachments';
import { paintMathSelection } from './widgets';
import type { AttachmentDocument } from '../../core/attachment-document';
import { projectDocument } from '../../core/attachment-document';
import { mergeTextAnchorEdits, type TextAnchorEdit } from '../primitives';

export interface ChangeEmitHost {
  readonly view: import('@codemirror/view').EditorView;
  readonly currentSyntaxMode: () => 'full' | 'no-table' | 'fast';
  readonly reconfigureSyntax: (mode: 'full' | 'fast') => void;
  readonly anchorEditsFor: (tr: import('@codemirror/state').Transaction) => TextAnchorEdit[];
  readonly onChange: (
    document: ReturnType<typeof projectDocument>,
    typing: boolean,
    documentFull: AttachmentDocument,
    compositionId: string | undefined,
    anchors: TextAnchorEdit[],
  ) => void;
  readonly onStructureChange?: () => void;
}

/** 挂到 EditorView.updateListener 的变更处理（防抖/即时派发）。 */
export function handleViewUpdate(update: ViewUpdate, host: ChangeEmitHost): void {
  if (update.selectionSet || update.docChanged) {
    for (const formula of update.view.contentDOM.querySelectorAll<HTMLElement>('.reading-rich-math[data-math-from]')) {
      paintMathSelection(formula, update.state, update.view);
    }
  }
  if (update.docChanged) {
    const len = update.state.doc.length;
    const lines = update.state.doc.lines;
    const mode = host.currentSyntaxMode();
    if (mode !== 'fast' && (len > 350_000 || lines > 14_000)) {
      host.reconfigureSyntax('fast');
    } else if (mode === 'fast' && len < 250_000 && lines < 10_000) {
      host.reconfigureSyntax('full');
    }
  }
  if (
    update.docChanged ||
    update.selectionSet ||
    (host.currentSyntaxMode() !== 'fast' && syntaxTree(update.startState) !== syntaxTree(update.state))
  )
    host.onStructureChange?.();

  if (update.transactions.some(tr => tr.isUserEvent('undo.workspace'))) return;
  const objects = update.state.field(attachmentField);
  if (update.docChanged || objects !== update.startState.field(attachmentField)) {
    const typing = update.transactions.every(tr => tr.isUserEvent('input.type'));
    const composing = update.view.composing || update.transactions.some(tr => tr.isUserEvent('input.type.compose'));
    const anchors = mergeTextAnchorEdits(update.transactions.flatMap(tr => host.anchorEditsFor(tr)));
    const emit = () => {
      const document = { text: host.view.state.doc.toString(), objects: host.view.state.field(attachmentField) };
      host.onChange(projectDocument(document), typing, document, composing ? compositionId : undefined, anchors);
    };
    let compositionId: string | undefined;
    if (composing) compositionId = crypto.randomUUID();
    if (update.state.doc.length > 200_000 && typing && !objects.length && !composing && !anchors.length) {
      window.setTimeout(emit, 120);
    } else {
      host.onChange(
        projectDocument({ text: update.state.doc.toString(), objects }),
        typing,
        { text: update.state.doc.toString(), objects },
        composing ? compositionId : undefined,
        anchors,
      );
    }
  }
}
