/** 单元格内公式的邻近插入：命中判定与源码草稿揭示。 */

type FormulaSide = 'left' | 'right';

/** 判断 (x,y) 命中的公式及其插入侧（inside=true 表示点在公式内部）。 */
export function adjacentFormula(
  cell: HTMLElement,
  x: number,
  y: number,
): { formula: HTMLElement; side: FormulaSide; inside: boolean } | null {
  const caret = document.caretRangeFromPoint(x, y)?.startContainer;
  const onText = caret?.nodeType === Node.TEXT_NODE && (caret.textContent ?? '').trim().length > 0;
  for (const formula of cell.querySelectorAll<HTMLElement>('[data-math-source]')) {
    const box = formula.getBoundingClientRect();
    if (y < box.top - 2 || y > box.bottom + 2) continue;
    if (x >= box.left && x <= box.right)
      return { formula, side: x < box.left + box.width / 2 ? 'left' : 'right', inside: true };
    const side: FormulaSide = x < box.left ? 'left' : 'right';
    if (!onText && x >= box.left - 12 && x <= box.right + 12) return { formula, side, inside: false };

    const range = document.createRange();
    range.selectNodeContents(cell);
    if (side === 'left') range.setEndBefore(formula);
    else range.setStartAfter(formula);
    if (!range.toString().trim()) return { formula, side, inside: false };
  }
  return null;
}

/** 把公式替换为 $...$ 源码草稿并按侧揭示插入点。 */
export function revealFormula(formula: HTMLElement, side: FormulaSide | 'inside'): void {
  const source = formula.dataset.mathSource;
  if (source === undefined) return;
  const draft = document.createElement('span');
  draft.dataset.cellFormulaSource = '';
  const text = document.createTextNode('$' + source + '$');
  draft.append(text);
  formula.replaceWith(draft);
  const selection = window.getSelection();
  if (!selection) return;
  selection.removeAllRanges();
  if (side === 'inside') {
    selection.setBaseAndExtent(text, 1, text, text.length - 1);
    return;
  }
  const range = document.createRange();
  if (side === 'left') range.setStartBefore(draft);
  else range.setStartAfter(draft);
  range.collapse(true);
  selection.addRange(range);
}
