/** 代码块复制按钮挂件：点击复制源码并短暂显示勾选反馈。 */
import { t } from '../../../core/i18n';
import { WidgetType } from '@codemirror/view';
import { setIcon } from '../../primitives';

export class CodeBlockCopy extends WidgetType {
  constructor(
    readonly code: string,
    readonly language: string,
  ) {
    super();
  }

  eq(other: CodeBlockCopy): boolean {
    return this.code === other.code && this.language === other.language;
  }

  toDOM(view: import('@codemirror/view').EditorView): HTMLElement {
    const document = view.dom.ownerDocument;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'md-code-copy';
    if (this.language) {
      const label = document.createElement('span');
      label.className = 'md-code-language';
      label.textContent = this.language;
      button.append(label);
    }
    const glyph = document.createElement('span');
    button.append(glyph);
    const update = (label: string, iconName: 'copy' | 'check') => {
      button.title = label;
      button.setAttribute('aria-label', label);
      setIcon(glyph, iconName);
    };
    const reset = () => update(t('复制代码'), 'copy');
    let timer = 0;
    reset();
    button.addEventListener('mousedown', event => event.preventDefault());
    button.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(this.code);
        update(t('已复制'), 'check');
      } catch {
        update(t('复制失败'), 'copy');
      }
      window.clearTimeout(timer);
      timer = window.setTimeout(reset, 1500);
    });
    return button;
  }
}
