/** 视图更新监听：公式选区重绘、语法降级迟滞与变更防抖派发。 */
import type { ViewUpdate } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import { attachmentField } from './attachments';
import { paintMathSelection } from './widgets';
import type { AttachmentDocument } from '../../core/attachment-document';
import { projectDocument } from '../../core/attachment-document';
import { sourceAttachments, storedPoints, packed } from './source-attachments';
import { mergeTextAnchorEdits, type TextAnchorEdit, type TextPointEdit } from '../primitives';

export interface ChangeEmitHost {
  readonly beforeChange?: () => void;
  readonly currentSyntaxMode: () => 'full' | 'no-table' | 'fast';
  readonly reconfigureSyntax: (mode: 'full' | 'fast') => void;
  readonly anchorEditsFor: (tr: import('@codemirror/state').Transaction) => TextAnchorEdit[];
  readonly onChange: (
    document: ReturnType<typeof projectDocument>,
    typing: boolean,
    documentFull: AttachmentDocument,
    compositionId: string | undefined,
    anchors: TextAnchorEdit[],
    points?: TextPointEdit,
  ) => void;
  readonly onStructureChange?: () => void;
}

/** 长文纯输入在一个有限时间窗内合并；保存屏障可以先取走这条通知。 */
export class ChangeDelivery {
  private pending?: () => void;
  private timer?: number;

  get waiting(): boolean {
    return this.pending !== undefined;
  }

  defer(emit: () => void): void {
    this.pending = emit;
    this.timer ??= window.setTimeout(() => this.flush(), 120);
  }

  flush(): void {
    const emit = this.pending;
    this.cancel();
    emit?.();
  }

  cancel(): void {
    if (this.timer !== undefined) window.clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = undefined;
  }
}

/** 挂到 EditorView.updateListener 的变更处理（合并/即时派发）。 */
export function handleViewUpdate(update: ViewUpdate, host: ChangeEmitHost, delivery: ChangeDelivery): void {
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

  if (update.transactions.some(tr => tr.isUserEvent('undo.workspace') || tr.isUserEvent('select.attachmentMode')))
    return;
  const objects = update.state.field(attachmentField);
  if (update.docChanged || objects !== update.startState.field(attachmentField)) {
    host.beforeChange?.();
    const typing = update.transactions.every(tr => tr.isUserEvent('input.type'));
    const composing = update.view.composing || update.transactions.some(tr => tr.isUserEvent('input.type.compose'));
    const anchors = mergeTextAnchorEdits(update.transactions.flatMap(tr => host.anchorEditsFor(tr)));
    const doc = update.state.doc;
    const before = storedPoints(update.startState),
      after = storedPoints(update.state);
    const points = before.length || after.length ? { before, after } : undefined;
    const compositionId = composing ? crypto.randomUUID() : undefined;
    const emit = () => {
      // 使用该事务的不可变文档；后续附件、撤销或重挂载不能篡改待派发内容。
      const document = update.state.facet(sourceAttachments)
        ? packed(doc.toString())
        : { text: doc.toString(), objects };
      host.onChange(projectDocument(document), typing, document, compositionId, anchors, points);
    };
    if (doc.length > 200_000 && typing && !objects.length && !composing && !anchors.length && !points) {
      delivery.defer(emit);
    } else {
      delivery.flush();
      emit();
    }
  }
}
