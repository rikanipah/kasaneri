/** 公式挂件渲染：KaTeX 渲染、选区高亮与锚点高亮层。 */
import { renderFormula } from '../markdown-ext';
import { paintMathSelection } from './math-selection';
import { lastIndentGuideColumn } from './indent';
import type { MathWidgetSpec } from './rich-widget';

/** 公式分支渲染：源码/预览切换、缩进引导与锚点高亮叠加。 */
export function renderMathContent(
  wrapper: HTMLElement,
  view: import('@codemirror/view').EditorView,
  math: MathWidgetSpec,
  value: string,
  highlight?: { types: string[]; ids: string; prerequisiteIds: string },
): void {
  if (math.strong) wrapper.classList.add('md-math-strong');
  if (math.block) {
    wrapper.classList.add('reading-rich-math-block');
    wrapper.classList.toggle('is-formula-editing', math.editing);
    if (math.quoted) wrapper.classList.add('reading-rich-quoted-math');
    if (math.indent) {
      wrapper.classList.add('md-indented-math');
      wrapper.style.setProperty('--md-indent-size', String(math.indent));
      const lastGuide = lastIndentGuideColumn(math.indent);
      if (lastGuide >= 0) {
        wrapper.classList.add('md-indent-guide');
        wrapper.style.setProperty('--md-guide-last-column', String(lastGuide));
      }
    }
  }
  const display = math.block === true;
  try {
    wrapper.innerHTML = renderFormula(math.formula, display);
  } catch {
    const fallback = document.createElement('span');
    fallback.className = 'katex-error';
    fallback.textContent = value;
    wrapper.append(fallback);
  }
  if (!math.editing) {
    wrapper.dataset.mathFrom = String(math.from);
    wrapper.dataset.mathTo = String(math.from + value.length);
    wrapper.dataset.mathLead = String(math.leadOffset ?? 0);
    wrapper.dataset.mathLen = String(value.length);
    paintMathSelection(wrapper, view.state, view, math.from);
  }
  if (highlight && highlight.types.length) {
    const targets = math.block
      ? wrapper.querySelectorAll<HTMLElement>('.katex-display > .katex > .katex-html,.katex-tag,.katex-error')
      : [wrapper];
    const { types, ids, prerequisiteIds } = highlight;
    const primaryType = types[types.length - 1];
    const background = [...types]
      .reverse()
      .map(kind => {
        const token = `var(--highlight-${kind}, var(--highlight-default))`;
        return `linear-gradient(${token}, ${token})`;
      })
      .join(', ');
    for (const target of targets) {
      target.classList.add('irtree-extracted', 'irtree-extracted-' + primaryType, 'math-highlight-run');
      target.style.setProperty('--math-highlight-paint', background);
      if (ids) target.dataset.anchorNodes = ids;
      if (prerequisiteIds) target.dataset.prerequisiteNodes = prerequisiteIds;
    }
  }
}
