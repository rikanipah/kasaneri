/** 为编辑器折叠和当前卡片大纲提供同一份 Markdown 标题位置。 */
import { t } from '../../core/i18n';
import {
  foldable,
  foldEffect,
  foldedRanges,
  forceParsing,
  syntaxTree,
  syntaxTreeAvailable,
  unfoldEffect,
} from '@codemirror/language';
import type { EditorState } from '@codemirror/state';
import { EditorView, WidgetType } from '@codemirror/view';
import { setIcon } from '../primitives';
import { formulaMatches } from './markdown-ext';
import type { ReadingEditor } from './reading-editor';
import {
  normalizeOutlineMode,
  OutlineReadingPointController,
  type OutlineMode,
  type OutlineReadingPointItem,
  type OutlineReadingPointTarget,
} from './outline-reading-points';

type Heading = { from: number; to: number; level: number; label: string };
const headingsCache = new WeakMap<ReturnType<typeof syntaxTree>, Heading[]>();

export function editorHeadings(state: EditorState): Heading[] {
  const tree = syntaxTree(state);
  const cached = headingsCache.get(tree);
  if (cached) return cached;
  const entries: Heading[] = [];
  tree.iterate({
    enter: node => {
      const match = /^(?:ATXHeading|SetextHeading)([1-6])$/.exec(node.name);
      if (!match) return;
      const title = state.doc.lineAt(node.from);
      const markers: Array<{ from: number; to: number }> = [];
      node.node.cursor().iterate(part => {
        if (
          /^(?:HeaderMark|EmphasisMark|CodeMark|HighlightMark|StrikethroughMark)$/.test(part.name) &&
          part.from < title.to
        ) {
          markers.push({ from: part.from, to: Math.min(part.to, title.to) });
        }
      });
      let label = '',
        at = node.from;
      for (const marker of markers) {
        label += state.sliceDoc(at, marker.from);
        at = marker.to;
      }
      label += state.sliceDoc(at, title.to);
      entries.push({ from: node.from, to: node.to, level: Number(match[1]), label: label.trim() });
      return false;
    },
  });
  const formulas = entries.length ? [...formulaMatches(state.doc.toString())] : [];
  const headings = entries.filter(
    entry => !formulas.some(match => match.index! <= entry.from && entry.from < match.index! + match[0].length),
  );
  headingsCache.set(tree, headings);
  return headings;
}

export class HeadingFoldControl extends WidgetType {
  constructor(
    readonly from: number,
    readonly to: number,
    readonly folded: boolean,
  ) {
    super();
  }
  eq(other: HeadingFoldControl): boolean {
    return other.from === this.from && other.to === this.to && other.folded === this.folded;
  }
  toDOM(view: EditorView): HTMLElement {
    const host = document.createElement('span');
    host.className = 'heading-fold-anchor';
    const control = document.createElement('button');
    control.type = 'button';
    control.className = 'heading-fold-button';
    const label = t(this.folded ? '展开标题' : '折叠标题');
    control.title = label;
    control.setAttribute('aria-label', label);
    control.setAttribute('aria-expanded', String(!this.folded));
    setIcon(control, this.folded ? 'chevron-right' : 'chevron-down');
    control.onmousedown = event => event.preventDefault();
    control.onclick = () => {
      const effect = this.folded ? unfoldEffect : foldEffect;
      const current = view.state.selection.main;
      const inside = !this.folded && current.from < this.to && current.to > this.from;
      view.dispatch({
        selection: inside ? { anchor: this.from } : undefined,
        effects: effect.of({ from: this.from, to: this.to }),
      });
      view.focus();
    };
    host.append(control);
    return host;
  }
}

export function headingFoldControl(state: EditorState, heading: Heading): HeadingFoldControl | null {
  const start = state.doc.lineAt(heading.from).from;
  const end = state.doc.lineAt(heading.to).to;
  let folded: { from: number; to: number } | undefined;
  foldedRanges(state).between(start, end, (from, to) => {
    if (from === end) folded = { from, to };
  });
  const range = folded ?? foldable(state, start, end);
  return range && range.from === end ? new HeadingFoldControl(range.from, range.to, !!folded) : null;
}

type OutlineEditors = { question: ReadingEditor; answer?: ReadingEditor } | null;

export function mountHeadingOutline(getEditors: () => OutlineEditors) {
  const toggle = document.getElementById('toggle-outline') as HTMLButtonElement;
  const panel = document.getElementById('editor-outline')!;
  const list = document.getElementById('editor-outline-list')!;
  const trees = document.getElementById('directory-pane')!;
  const modeHeadings = document.getElementById('outline-mode-headings') as HTMLButtonElement | null;
  const modePoints = document.getElementById('outline-mode-reading-points') as HTMLButtonElement | null;
  let frame: number | undefined;
  let mode: OutlineMode = 'headings';
  const pointController = new OutlineReadingPointController(undefined, undefined, () => refresh());

  const visibleEditors = () => {
    const editors = getEditors();
    if (!editors) return [];
    const entries: Array<{ editor: ReadingEditor }> = [{ editor: editors.question }];
    if (editors.answer) entries.push({ editor: editors.answer });
    return entries.filter(entry => !entry.editor.view.dom.closest('.is-answer-hidden,[hidden]'));
  };

  const pointTarget = (editor: ReadingEditor): OutlineReadingPointTarget => ({
    get state() {
      return editor.view.state;
    },
    dispatch: tr => editor.view.dispatch(tr),
    focus: () => editor.focus(),
    renameReadingPoint: (id, name) => editor.renameReadingPoint(id, name),
    removeReadingPoint: id => editor.removeReadingPoint(id),
    locateReadingPoint: id => editor.locateReadingPoint(id),
  });

  const beginRename = (
    row: HTMLElement,
    item: OutlineReadingPointItem,
    targets: readonly OutlineReadingPointTarget[],
  ) => {
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'outline-point-input';
    input.value = item.name;
    input.spellcheck = false;
    input.setAttribute('aria-label', t('重命名阅读点'));
    row.replaceChildren(input);
    let finished = false;
    const finish = (commit: boolean) => {
      if (finished) return;
      finished = true;
      if (commit) {
        const name = input.value.trim();
        if (name && name !== item.name) pointController.rename(targets, item.id, name);
      }
      refresh();
    };
    input.onkeydown = event => {
      if (event.isComposing) return;
      if (event.key === 'Enter') {
        event.preventDefault();
        finish(true);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        finish(false);
      }
    };
    input.onblur = () => finish(true);
    input.focus();
    input.select();
  };

  const renderReadingPoints = (targets: readonly OutlineReadingPointTarget[]) => {
    const items = pointController.items(targets);
    list.replaceChildren();
    if (!items.length) {
      const empty = document.createElement('p');
      empty.className = 'editor-outline-empty';
      empty.textContent = t('暂无阅读点');
      list.append(empty);
      return;
    }
    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'outline-point-row';
      const nameButton = document.createElement('button');
      nameButton.type = 'button';
      nameButton.className = 'outline-heading outline-point-name';
      nameButton.textContent = item.name;
      nameButton.title = item.name;
      if (item.flashing) {
        nameButton.classList.add('is-flashing');
        nameButton.setAttribute('aria-current', 'true');
      }
      nameButton.onclick = () => {
        pointController.locate(targets, item.id);
        refresh();
      };
      const renameButton = document.createElement('button');
      renameButton.type = 'button';
      renameButton.className = 'outline-point-action';
      renameButton.title = t('重命名阅读点');
      renameButton.setAttribute('aria-label', t('重命名阅读点'));
      setIcon(renameButton, 'pencil');
      renameButton.onmousedown = event => event.preventDefault();
      renameButton.onclick = () => beginRename(row, item, targets);
      const removeButton = document.createElement('button');
      removeButton.type = 'button';
      removeButton.className = 'outline-point-action';
      removeButton.title = t('删除阅读点');
      removeButton.setAttribute('aria-label', t('删除阅读点'));
      setIcon(removeButton, 'trash-2');
      removeButton.onmousedown = event => event.preventDefault();
      removeButton.onclick = () => {
        pointController.remove(targets, item.id);
        refresh();
      };
      row.append(nameButton, renameButton, removeButton);
      list.append(row);
    }
  };

  const refresh = () => {
    toggle.disabled = !getEditors();
    if (panel.hidden || frame !== undefined) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      if (panel.hidden) return;
      const entries = visibleEditors();
      const views = entries.map(entry => entry.editor.view);
      if (mode === 'reading-points') {
        renderReadingPoints(entries.map(entry => pointTarget(entry.editor)));
        return;
      }
      let complete = true;
      for (const view of views) {
        if (!syntaxTreeAvailable(view.state, view.state.doc.length))
          complete = forceParsing(view, view.state.doc.length, 20) && complete;
      }
      if (!complete) refresh();
      const headings = views.flatMap(view => editorHeadings(view.state).map(heading => ({ view, heading })));
      list.replaceChildren();
      if (!headings.length) {
        const empty = document.createElement('p');
        empty.className = 'editor-outline-empty';
        empty.textContent = t('暂无标题');
        list.append(empty);
        return;
      }
      const bases = new Map<EditorView, number>();
      for (const { view, heading } of headings) bases.set(view, Math.min(bases.get(view) ?? 6, heading.level));
      const activeView = views.find(view => view.hasFocus) ?? views[0];
      const active = headings
        .filter(({ view, heading }) => view === activeView && heading.from <= view.state.selection.main.head)
        .at(-1)?.heading;
      for (const { view, heading } of headings) {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'outline-heading';
        item.style.setProperty('--outline-depth', String(heading.level - bases.get(view)!));
        item.textContent = heading.label || t('未命名');
        item.title = item.textContent;
        if (heading === active) item.setAttribute('aria-current', 'location');
        item.onclick = () => {
          const effects = [EditorView.scrollIntoView(heading.from, { y: 'start', yMargin: 16 })];
          foldedRanges(view.state).between(heading.from, heading.from, (from, to) => {
            if (from <= heading.from && heading.from < to) effects.push(unfoldEffect.of({ from, to }));
          });
          view.dispatch({ selection: { anchor: heading.from }, effects });
          view.focus();
        };
        list.append(item);
      }
    });
  };

  const applyMode = (next: OutlineMode) => {
    mode = normalizeOutlineMode(next);
    panel.dataset.mode = mode;
    modeHeadings?.setAttribute('aria-selected', String(mode === 'headings'));
    modePoints?.setAttribute('aria-selected', String(mode === 'reading-points'));
    refresh();
  };
  modeHeadings?.addEventListener('click', () => applyMode('headings'));
  modePoints?.addEventListener('click', () => applyMode('reading-points'));
  panel.dataset.mode = mode;

  const togglePanel = (open: boolean) => {
    panel.hidden = !open;
    trees.inert = open;
    toggle.setAttribute('aria-expanded', String(open));
    if (open) {
      for (const popover of trees.querySelectorAll<HTMLElement>(':popover-open')) popover.hidePopover();
      refresh();
    } else pointController.cancelFlash();
  };

  toggle.onclick = () => togglePanel(panel.hidden === true);
  return {
    refresh,
    setMode: applyMode,
    getMode: () => mode,
    setVisible: (available: boolean) => {
      toggle.hidden = !available;
      if (!available) togglePanel(false);
      refresh();
    },
  };
}
