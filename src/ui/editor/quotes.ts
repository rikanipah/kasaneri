/** 在 Markdown 引用源码上定位提示框标题与折叠范围。 */
import { StateEffect, StateField, type EditorState } from '@codemirror/state';
import { syntaxTree } from '@codemirror/language';
import { Decoration, EditorView, WidgetType } from '@codemirror/view';
import { t } from '../../core/i18n';

type Callout = {
  from: number;
  markerTo: number;
  headerFrom: number;
  bodyFrom: number;
  bodyTo: number;
  kind: string;
  fold: '+' | '-' | '';
  hasTitle: boolean;
};
type LocatedCallout = Callout & { quoteFrom: number };
const cache = new WeakMap<EditorState['doc'], { tree: ReturnType<typeof syntaxTree>; callouts: Callout[] }>();

export const toggleQuoteCallout = StateEffect.define<{ at: number; collapsed: boolean }>();
export const foldedCallouts = StateField.define<ReadonlyMap<number, boolean>>({
  create: () => new Map(),
  update(previous, tr) {
    let current = previous;
    if (tr.docChanged) {
      const mapped = new Map<number, boolean>();
      for (const [at, collapsed] of previous) {
        const next = tr.changes.mapPos(at, 1);
        if (tr.newDoc.sliceString(next, next + 2) === '[!') mapped.set(next, collapsed);
      }
      current = mapped;
    }
    for (const effect of tr.effects)
      if (effect.is(toggleQuoteCallout)) {
        const updated = new Map(current);
        updated.set(effect.value.at, effect.value.collapsed);
        current = updated;
      }
    return current;
  },
});
export const hiddenCalloutBody = Decoration.replace({ block: true });

export function quoteCallouts(state: EditorState): readonly Callout[] {
  const tree = syntaxTree(state),
    cached = cache.get(state.doc);
  if (cached?.tree === tree) return cached.callouts;
  const callouts: LocatedCallout[] = [];
  tree.iterate({
    enter(node) {
      if (node.name !== 'Paragraph' || node.node.parent?.name !== 'Blockquote') return;
      const quote = node.node.parent;
      const line = state.doc.lineAt(node.from);
      const match = /^((?:[ \t]*>[ \t]?)+[ \t]*)\[!([a-z][\w-]*)\]([+-]?)(?:[ \t]+|$)/i.exec(line.text);
      if (!match) return;
      const from = line.from + match[1].length,
        markerTo = line.from + match[0].length;
      callouts.push({
        from,
        markerTo,
        headerFrom: line.from,
        bodyFrom: line.to,
        bodyTo: quote.to,
        kind: match[2],
        fold: match[3] as Callout['fold'],
        hasTitle: !!line.text.slice(match[0].length).trim(),
        quoteFrom: quote.from,
      });
    },
  });
  const nextByQuote = new Map<number, LocatedCallout>();
  for (let i = callouts.length - 1; i >= 0; i--) {
    const callout = callouts[i],
      next = nextByQuote.get(callout.quoteFrom);
    if (next) callout.bodyTo = state.doc.lineAt(next.headerFrom - 1).to;
    nextByQuote.set(callout.quoteFrom, callout);
  }
  cache.set(state.doc, { tree, callouts });
  return callouts;
}

export class QuoteCalloutMarker extends WidgetType {
  constructor(
    readonly callout: Callout,
    readonly collapsed: boolean,
    readonly showSource: boolean,
  ) {
    super();
  }
  eq(other: QuoteCalloutMarker): boolean {
    const a = this.callout,
      b = other.callout;
    return (
      a.from === b.from &&
      a.bodyFrom === b.bodyFrom &&
      a.bodyTo === b.bodyTo &&
      a.kind === b.kind &&
      a.fold === b.fold &&
      a.hasTitle === b.hasTitle &&
      this.collapsed === other.collapsed &&
      this.showSource === other.showSource
    );
  }
  toDOM(view: EditorView): HTMLElement {
    const marker = document.createElement('span');
    const { from, kind, bodyFrom, bodyTo, fold, hasTitle } = this.callout;
    if (fold && bodyTo > bodyFrom) {
      const control = document.createElement('button');
      control.type = 'button';
      control.className = 'md-callout-fold';
      control.textContent = this.collapsed ? '▸' : '▾';
      control.setAttribute('aria-label', t(this.collapsed ? '展开' : '折叠行'));
      control.setAttribute('aria-expanded', String(!this.collapsed));
      control.onmousedown = event => event.preventDefault();
      control.onclick = () => {
        const { main } = view.state.selection;
        const selection =
          !this.collapsed && main.from < bodyTo && main.to > bodyFrom ? { anchor: bodyFrom } : undefined;
        view.dispatch({ selection, effects: toggleQuoteCallout.of({ at: from, collapsed: !this.collapsed }) });
      };
      marker.append(control);
    }
    if (!this.showSource && !hasTitle) marker.append(kind);
    return marker;
  }
}
