/** 在现有右键菜单内切换文字格式。仅在已有文字选区时创建入口。 */
import { t } from '../../core/i18n';
import { isolateHistory } from '@codemirror/commands';
import { syntaxTree, syntaxTreeAvailable } from '@codemirror/language';
import type { EditorView } from '@codemirror/view';
import { positionMenu } from '../primitives';
import { toggleWrap } from './toggle-wrap';
import { inlineStyleMatcher, inlineStyles } from './text-styles';
import { intersectsProtectedInline, toggleCellInline } from './widgets/table-cell-edit';

const pairs = [{ open: '**', close: '**' }, { open: '*', close: '*' }, { open: '~~', close: '~~' }, ...inlineStyles];
function styleRemovals(view: EditorView) {
  const { state } = view;
  const { from, to } = state.selection.main;
  const edits: { from: number; to: number }[] = [];
  const matchStyle = inlineStyleMatcher(state);
  const line = state.doc.lineAt(from);
  const removePair = (open: { from: number; to: number }, close: { from: number; to: number }) => {
    if (from > open.to || to < close.from) return;
    edits.push({ from: open.from, to: open.to }, { from: close.from, to: close.to });
  };
  syntaxTree(state).iterate({
    from: line.from,
    to: state.doc.lineAt(to).to,
    enter: node => {
      if (node.name === 'Link' && line.number !== state.doc.lineAt(to).number) return false;
      if (
        [
          'Table',
          'Image',
          'InlineCode',
          'FencedCode',
          'HTMLBlock',
          'URL',
          'InlineMath',
          'BlockMath',
          'LinkTitle',
        ].includes(node.name)
      )
        return false;
      if (['StrongEmphasis', 'Emphasis', 'Strikethrough', 'Highlight'].includes(node.name)) {
        const first = node.node.firstChild,
          last = node.node.lastChild;
        if (first && last && first.to <= last.from && first.name.endsWith('Mark') && last.name === first.name)
          removePair(first, last);
      }
      if (node.name !== 'HTMLTag') return;
      const open = matchStyle(node);
      if (open) removePair(open, node);
    },
  });
  return edits.sort((a, b) => a.from - b.from);
}
export function appendClipboardMenu(
  menu: HTMLElement,
  options: { canCut: boolean; canCopy: boolean; canPaste: boolean; onBeforeAction?: () => void },
): void {
  const actions: Array<readonly [string, 'cut' | 'copy' | 'paste']> = [];
  if (options.canCut) actions.push(['剪切', 'cut']);
  if (options.canCopy) actions.push(['复制', 'copy']);
  if (options.canPaste) actions.push(['粘贴', 'paste']);
  if (!actions.length) return;
  for (const [label, action] of actions) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.action = label;
    button.textContent = t(label);
    button.setAttribute('role', 'menuitem');
    button.onmousedown = e => e.preventDefault();
    button.onclick = e => {
      e.stopPropagation();
      menu.hidden = true;
      options.onBeforeAction?.();
      window.reading?.editAction?.(action);
    };
    menu.append(button);
  }
}

export function appendTextStyleMenu(menu: HTMLElement, event: MouseEvent, view: EditorView, cell?: HTMLElement) {
  const state = view.state;
  if (state.readOnly) return;
  const { from, to } = state.selection.main;
  let clearOnly = false;
  if (!cell) {
    if (from === to) return;
    const multiline = state.doc.lineAt(from).number !== state.doc.lineAt(to).number;
    if (multiline && !syntaxTreeAvailable(state, to)) return;
    clearOnly = multiline;
    let blocked = false;
    syntaxTree(state).iterate({
      from,
      to,
      enter: node => {
        if (node.to <= from || node.from >= to) return false;
        if (/^(FencedCode|HTMLBlock|Table|BlockMath)$/.test(node.name)) blocked = true;
        if (/^(InlineCode|URL|InlineMath|LinkTitle)$/.test(node.name)) clearOnly = true;
      },
    });
    if ((!multiline && blocked) || (clearOnly && !styleRemovals(view).length)) return;
  }
  const range = cell ? window.getSelection()?.getRangeAt(0).cloneRange() : null;
  if (cell && range) clearOnly = intersectsProtectedInline(cell, range);
  const button = (label: string, run: () => void) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.setAttribute('role', 'menuitem');
    b.onmousedown = e => e.preventDefault();
    b.onclick = e => {
      e.stopPropagation();
      run();
    };
    menu.append(b);
  };
  button(t('文字格式'), () => {
    menu.replaceChildren();
    menu.classList.remove('has-tones');
    const choices = [
      [t('加粗'), 'bold'],
      [t('斜体'), 'italic'],
      [t('删除线'), 'strikeThrough'],
      [t('下划线'), 'underline'],
      [t('上标'), 'superscript'],
      [t('下标'), 'subscript'],
      [t('红色文字'), 'foreColor', '#cf4249'],
      [t('蓝色文字'), 'foreColor', '#397bd5'],
      [t('黄色高亮'), 'hiliteColor', '#fff1a8'],
      [t('清除格式'), 'removeFormat'],
    ] as const;
    choices.forEach((choice, i) => {
      if (clearOnly && choice[1] !== 'removeFormat') return;
      button(choice[0], () => {
        menu.hidden = true;
        if (view.state.doc !== state.doc || view.state.readOnly || !view.dom.isConnected) return;
        if (cell && range) {
          if (!cell.isContentEditable || !cell.contains(range.commonAncestorContainer)) return;
          cell.focus();
          const sel = window.getSelection();
          sel?.removeAllRanges();
          sel?.addRange(range);
          toggleCellInline(cell, choice[1], choice[2]);
          return;
        }
        if (!view.state.selection.eq(state.selection)) return;
        const style = pairs[i];
        if (style) toggleWrap(view, style.open, style.close);
        else {
          const changes = styleRemovals(view);
          if (changes.length)
            view.dispatch({ changes, userEvent: 'input.format', annotations: isolateHistory.of('full') });
          view.focus();
        }
      });
    });
    positionMenu(menu, event);
  });
}
