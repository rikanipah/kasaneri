import { t } from '../core/i18n';
import { EditorView, WidgetType } from '@codemirror/view';
import { setIcon } from './icons';


export function externalUrl(value: string): string | null {
  if (!/^(?:https?|file):\/\//i.test(value)) return null;
  try { return new URL(value).href; } catch { return null; }
}

export function decorateExternalLink(link: HTMLAnchorElement, url: string): void {
  link.removeAttribute('href');
  if (!link.title) link.title = url;
  link.dataset.editorLink = url;
  const marker = document.createElement('span');
  marker.className = 'external-link-mark';
  marker.textContent = '↗';
  marker.setAttribute('aria-hidden', 'true');
  link.append(marker);
}

export class TaskCheckbox extends WidgetType {
  constructor(readonly from: number, readonly checked: boolean, readonly readOnly: boolean) {
    super();
  }

  eq(other: TaskCheckbox): boolean {
    return this.from === other.from && this.checked === other.checked && this.readOnly === other.readOnly;
  }

  toDOM(view: EditorView): HTMLElement {
    const checkbox = view.dom.ownerDocument.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'md-task-checkbox';
    checkbox.checked = this.checked;
    checkbox.disabled = this.readOnly;
    checkbox.setAttribute('aria-label', t(this.checked ? '已完成任务' : '未完成任务'));
    checkbox.addEventListener('mousedown', event => event.preventDefault());
    checkbox.addEventListener('change', () => {
      if (view.state.readOnly) return;
      view.dispatch({ changes: { from: this.from + 1, to: this.from + 2, insert: checkbox.checked ? 'x' : ' ' }, userEvent: 'input.task' });
    });
    return checkbox;
  }
}

export class CodeBlockCopy extends WidgetType {
  constructor(readonly code: string, readonly language: string) {
    super();
  }

  eq(other: CodeBlockCopy): boolean {
    return this.code === other.code && this.language === other.language;
  }

  toDOM(view: EditorView): HTMLElement {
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
