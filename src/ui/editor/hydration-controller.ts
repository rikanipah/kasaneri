/** 块级装饰水合场与视口级行内插件装配管理。 */
import { StateField, Transaction } from '@codemirror/state';
import { EditorView, ViewPlugin, type DecorationSet } from '@codemirror/view';
import { syntaxTree, foldEffect, unfoldEffect } from '@codemirror/language';
import { setAttachmentObjects } from './attachments';
import { toggleQuoteCallout } from './quotes';
import {
  buildViewportDecorations,
  createBlockDecorationState,
  hydrateBlocksEffect,
  unhydratedGaps,
  updateBlockDecorationState,
  type BlockDecorationState,
  type EditorDecorationInput,
} from './decorations';
import { redraw } from './core-setup';

export type ViewportDecorationHost = {
  readonly destroyed: boolean;
  readonly trackFormatAnchors: (tr: Transaction) => void;
  readonly decorationInput: (state: import('@codemirror/state').EditorState) => EditorDecorationInput;
  readonly blockField: () => StateField<BlockDecorationState>;
  readonly currentSyntaxMode: () => 'full' | 'no-table' | 'fast';
  readonly mousePress: () => import('@codemirror/state').EditorState | null;
};

/** 块级装饰状态场：结构/语法树变化全量重建，文档变化增量映射。 */
export function createBlockDecorationField(host: ViewportDecorationHost): StateField<BlockDecorationState> {
  const hasStructuralEffect = (tr: Transaction) =>
    tr.effects.some(
      effect =>
        effect.is(redraw) ||
        effect.is(setAttachmentObjects) ||
        effect.is(foldEffect) ||
        effect.is(unfoldEffect) ||
        effect.is(toggleQuoteCallout),
    );
  return StateField.define<BlockDecorationState>({
    create: state => createBlockDecorationState(host.decorationInput(state)),
    update: (old, tr) => {
      // 文字格式只增删标记，在装饰投影和保存前按事务移动原文锚点。
      if (tr.docChanged && tr.isUserEvent('input.format')) host.trackFormatAnchors(tr);
      const treeChanged = host.currentSyntaxMode() !== 'fast' && syntaxTree(tr.startState) !== syntaxTree(tr.state);
      const structural = hasStructuralEffect(tr);
      const hydrate = tr.effects.some(effect => effect.is(hydrateBlocksEffect));
      if (!tr.docChanged && !tr.selection && !structural && !treeChanged && !hydrate) return old;
      return updateBlockDecorationState(
        old,
        tr,
        host.decorationInput(tr.state),
        structural || (treeChanged && tr.state.doc.length <= 50_000),
      );
    },
    provide: field => EditorView.decorations.from(field, val => val.decos),
  });
}

/** 视口级行内装饰插件：文档/视口/选区变化或语法树变化时重建。 */
export function createInlineDecorationPlugin(host: ViewportDecorationHost): ViewPlugin<{ decorations: DecorationSet }> {
  const hasStructuralEffect = (tr: Transaction) =>
    tr.effects.some(
      effect =>
        effect.is(redraw) ||
        effect.is(setAttachmentObjects) ||
        effect.is(foldEffect) ||
        effect.is(unfoldEffect) ||
        effect.is(toggleQuoteCallout),
    );
  const hasHydrateEffect = (tr: Transaction) => tr.effects.some(effect => effect.is(hydrateBlocksEffect));
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      private rendered: EditorView['viewport'];
      private checkFrame = 0;

      constructor(view: EditorView) {
        this.rendered = view.viewport;
        this.decorations = buildViewportDecorations(
          host.decorationInput(view.state),
          view.visibleRanges,
          view.state.field(host.blockField()).decos,
        );
        hydrateViewport(view, host);
      }
      update(update: import('@codemirror/view').ViewUpdate) {
        this.rendered = update.view.viewport;
        const structural = update.transactions.some(hasStructuralEffect);
        const hydrated = update.transactions.some(hasHydrateEffect);
        const treeChanged = update.transactions.some(
          tr => host.currentSyntaxMode() !== 'fast' && syntaxTree(tr.startState) !== syntaxTree(tr.state),
        );
        if (
          update.docChanged ||
          update.viewportChanged ||
          update.selectionSet ||
          structural ||
          hydrated ||
          treeChanged
        ) {
          const bState = update.state.field(host.blockField());
          this.decorations = buildViewportDecorations(
            host.decorationInput(update.state),
            update.view.visibleRanges,
            bState.decos,
          );
          hydrateViewport(update.view, host);
        }
      }

      // 从整屏块直接跳到另一整屏块时，两边的可见文字范围都可能为空。
      // 等滚动测量结束，只有插件未收到新视口时才补一次不改文档和选区的更新。
      checkBlockJump(view: EditorView) {
        if (this.checkFrame || view.visibleRanges.length) return;
        this.checkFrame = requestAnimationFrame(() => {
          this.checkFrame = 0;
          if (host.destroyed || view.composing || view.visibleRanges.length) return;
          const { from, to } = view.viewport;
          if (from !== this.rendered.from || to !== this.rendered.to)
            view.dispatch({ annotations: Transaction.addToHistory.of(false) });
        });
      }

      destroy() {
        if (this.checkFrame) cancelAnimationFrame(this.checkFrame);
      }
    },
    {
      decorations: plugin => plugin.decorations,
      eventObservers: {
        scroll(_event, view) {
          this.checkBlockJump(view);
        },
      },
    },
  );
}

/** 视口优先水合：对每个可视范围收集未水合间隙，异步派发水合效果。 */
function hydrateViewport(view: EditorView, host: ViewportDecorationHost): void {
  const bState = view.state.field(host.blockField());
  if (bState.totalLen <= 0) return;
  if (bState.hydrated.length === 1 && bState.hydrated[0][0] === 0 && bState.hydrated[0][1] >= bState.totalLen) return;
  let needFrom = Infinity,
    needTo = 0;
  for (const r of view.visibleRanges) {
    const vFrom = Math.max(0, r.from - 12_000),
      vTo = Math.min(bState.totalLen, r.to + 12_000);
    for (const [gFrom, gTo] of unhydratedGaps(bState.hydrated, vFrom, vTo)) {
      if (gFrom < needFrom) needFrom = gFrom;
      if (gTo > needTo) needTo = gTo;
    }
  }
  if (needTo > needFrom) {
    queueMicrotask(() => {
      if (host.destroyed) return;
      const cur = view.state.field(host.blockField());
      if (!unhydratedGaps(cur.hydrated, needFrom, needTo).length) return;
      view.dispatch({
        effects: hydrateBlocksEffect.of({ from: needFrom, to: needTo }),
        annotations: Transaction.addToHistory.of(false),
      });
    });
  }
}

const redrawFrames = new WeakMap<EditorView, number>();

/** 选区重绘帧调度（交互控制器共享）。 */
export function scheduleSelectionRedraw(view: EditorView): void {
  const prev = redrawFrames.get(view);
  if (prev) cancelAnimationFrame(prev);
  redrawFrames.set(
    view,
    requestAnimationFrame(() => {
      redrawFrames.delete(view);
      view.dispatch({ effects: redraw.of() });
    }),
  );
}

/** destroy 时取消未完成的水合帧。 */
export function destroyHydration(view: EditorView): void {
  const prev = redrawFrames.get(view);
  if (prev) cancelAnimationFrame(prev);
  redrawFrames.delete(view);
}
