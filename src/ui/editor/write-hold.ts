/** 暂停单个 CodeMirror 视图的内容与附件变更，其他编辑器不加入本次保存屏障。 */
import { Compartment, EditorState, Prec, StateEffect, type Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { setAttachmentObjects } from './attachments';

type HoldState = { guard: Compartment; count: number };
const current = new WeakMap<EditorView, HoldState>();
const pendingInput = new WeakMap<EditorView, number>();

export const hasPendingEditorInput = (view: EditorView): boolean => pendingInput.has(view);

export function beginEditorInput(view: EditorView): () => void {
  pendingInput.set(view, (pendingInput.get(view) ?? 0) + 1);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const count = pendingInput.get(view) ?? 0;
    if (count > 1) pendingInput.set(view, count - 1);
    else pendingInput.delete(view);
  };
}

const sealed: Extension = [
  Prec.highest(EditorState.readOnly.of(true)),
  Prec.highest(EditorView.editable.of(false)),
  EditorState.transactionFilter.of(transaction =>
    transaction.docChanged || transaction.effects.some(effect => effect.is(setAttachmentObjects)) ? [] : transaction,
  ),
];

export function holdEditorWrites(view: EditorView): () => void {
  let state = current.get(view);
  if (!state) {
    const guard = new Compartment();
    view.dispatch({ effects: StateEffect.appendConfig.of(guard.of(sealed)) });
    state = { guard, count: 1 };
    current.set(view, state);
  } else {
    if (!state.count) view.dispatch({ effects: state.guard.reconfigure(sealed) });
    state.count++;
  }
  const held = state;
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    if (--held.count === 0) view.dispatch({ effects: held.guard.reconfigure([]) });
  };
}
