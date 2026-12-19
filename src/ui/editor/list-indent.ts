/**
 * 以 Markdown 列表项为缩进单位，保留子树和续行。只改前导空格及序号，正文锚点随原文映射。
 */
import { syntaxTree } from '@codemirror/language';
import { insertNewlineContinueMarkupCommand } from '@codemirror/lang-markdown';
import { EditorSelection } from '@codemirror/state';
import { isolateHistory } from '@codemirror/commands';
import type { EditorView } from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';

const exitListLevel = insertNewlineContinueMarkupCommand({ nonTightLists: false });

/** 空任务直接退出一层，避免第二项按默认规则转为松散列表。其他回车仍由 Markdown 处理。 */
export function exitEmptyTask(view: EditorView): boolean {
  const { state } = view;
  const { main, ranges } = state.selection;
  if (state.readOnly || view.composing || ranges.length !== 1 || !main.empty) return false;
  const line = state.doc.lineAt(main.head);
  if (main.head !== line.to || !/[-+*] {1,4}\[[ xX]\] +$/.test(line.text)) return false;
  const marker = syntaxTree(state).resolveInner(line.from + line.text.lastIndexOf(']'), -1);
  const item = marker.parent?.parent;
  if (marker.name !== 'TaskMarker' || item?.name !== 'ListItem' || item.parent?.name !== 'BulletList') return false;
  return exitListLevel(view);
}

export function indentList(view: EditorView, out = false): boolean {
  const { state } = view,
    { doc } = state,
    sel = state.selection.main;
  if (state.readOnly || view.composing || state.selection.ranges.length !== 1) return false;
  const tree = syntaxTree(state);
  const line = doc.lineAt(sel.from);
  const match = /^ *(?:\d{1,9}[.)]|[*+-]) +/.exec(line.text);
  if (!match) return false;
  let item: SyntaxNode | null = tree.resolveInner(line.from + match[0].length, -1);
  while (item && item.name !== 'ListItem') item = item.parent;
  const list = item?.parent;
  if (!item || !list || doc.lineAt(item.from).from !== line.from || !['OrderedList', 'BulletList'].includes(list.name))
    return false;
  const siblings = list.getChildren('ListItem');
  const first = siblings.findIndex(el => el.from === item.from);
  if (first < 0) return false;
  let last = first;
  const end = sel.to > sel.from && doc.lineAt(sel.to).from === sel.to ? sel.to - 1 : sel.to;
  while (last + 1 < siblings.length && siblings[last + 1].from <= end) last++;
  if (end > siblings[last].to) return false;
  const ordered = list.name === 'OrderedList';
  const mark = (node: SyntaxNode) => doc.lineAt(node.from).text.match(/^( *)(\d{1,9}[.)]|[-+*])( +)/);
  const outer = list.parent?.name === 'ListItem' ? list.parent : null;
  const previous = siblings[first - 1];
  if (out && !outer) return false;
  if (!out && !previous) return true;
  const parent = out ? outer! : previous;
  const target = mark(parent);
  if (!target) return false;
  const number = (node: SyntaxNode) => parseInt(mark(node)?.[2] ?? '1', 10);
  const moved = siblings.slice(first, last + 1);
  const indent = out ? target[1].length : target[0].length;
  const edits: { from: number; to: number; insert: string }[] = [];
  const rewrite = (node: SyntaxNode, spaces: number, ordinal: number) => {
    const old = mark(node);
    if (!old) return;
    const prefix = ' '.repeat(spaces) + (ordered ? String(ordinal) + old[2].slice(-1) : old[2]) + old[3];
    const start = doc.lineAt(node.from);
    if (prefix === old[0]) return;
    edits.push({ from: start.from, to: start.from + old[0].length, insert: prefix });
    const delta = prefix.length - old[0].length;
    if (!delta) return;
    for (let n = start.number + 1; n <= doc.lineAt(node.to).number; n++) {
      const next = doc.line(n);
      if (!next.text.trim()) continue;
      const before = /^ */.exec(next.text)![0].length;
      edits.push({ from: next.from, to: next.from + before, insert: ' '.repeat(Math.max(0, before + delta)) });
    }
  };
  if (out) {
    const upper = parent.parent;
    if (!upper || upper.name !== list.name) return false;
    const top = upper.getChildren('ListItem');
    const pos = top.findIndex(node => node.from === parent.from);
    if (pos < 0) return false;
    const start = number(top[0]);
    moved.forEach((node, i) => rewrite(node, indent, start + pos + 1 + i));
    if (ordered) {
      siblings.slice(last + 1).forEach((node, i) => rewrite(node, doc.lineAt(node.from).text.search(/\S/), i + 1));
      top.slice(pos + 1).forEach((node, i) => rewrite(node, indent, start + pos + 1 + moved.length + i));
    }
  } else {
    const nested = parent.lastChild?.name === list.name ? parent.lastChild.getChildren('ListItem') : [];
    const start = nested.length ? number(nested[0]) + nested.length : 1;
    moved.forEach((node, i) => rewrite(node, indent, start + i));
    if (ordered)
      siblings
        .slice(last + 1)
        .forEach((node, i) => rewrite(node, match[0].search(/\S/), number(siblings[0]) + first + i));
  }
  if (!edits.length) return true;
  const changes = state.changes(edits);
  const anchor = changes.mapPos(sel.anchor, sel.anchor < sel.head ? -1 : 1);
  const head = changes.mapPos(sel.head, sel.head < sel.anchor ? -1 : 1);
  view.dispatch({
    changes,
    selection: EditorSelection.single(anchor, head),
    scrollIntoView: true,
    userEvent: out ? 'delete.dedent' : 'input.indent',
    annotations: isolateHistory.of('full'),
  });
  return true;
}
