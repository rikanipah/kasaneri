/** 本机固定字段。当前窗口尚未提交的修改仍须拦截切库。 */
import { t } from '../../core/i18n';

type Field = 'title' | 'content' | 'answer' | 'tags';
const drafts = new WeakMap<HTMLElement, () => boolean>();
export function hasCardDraft(form: HTMLElement | null) {
  return form ? (drafts.get(form)?.() ?? false) : false;
}

export function createFieldPins(form: HTMLFormElement, message: (text: string) => void) {
  const fields: Array<{ dirty: () => boolean; reset: () => void }> = [];
  drafts.set(form, () => fields.some(field => field.dirty()));
  function bind(
    name: Field,
    section: HTMLDetailsElement,
    input: HTMLInputElement | HTMLTextAreaElement,
    read = () => input.value,
    write = (value: string) => {
      input.value = value;
    },
  ) {
    const key = 'kn.createPins.v1.' + name;
    let pinned = false;
    try {
      const stored = localStorage.getItem(key);
      if (stored !== null) {
        pinned = true;
        write(stored);
      }
    } catch {
      /* 禁用本机存储时仍可新建 */
    }
    let baseline = read();
    const summary = section.querySelector('summary')!;
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.pinField = name;
    const refresh = () => {
      button.textContent = pinned ? t('已固定') : t('固定');
      button.setAttribute('aria-pressed', String(pinned));
    };
    const save = () => {
      try {
        if (pinned) localStorage.setItem(key, read());
        else localStorage.removeItem(key);
      } catch {
        message(t('固定内容未能保存到本机。'));
      }
    };
    button.onclick = event => {
      event.preventDefault();
      event.stopPropagation();
      pinned = !pinned;
      save();
      refresh();
    };
    refresh();
    summary.append(button);
    const changed = () => {
      if (pinned) save();
    };
    input.addEventListener('input', changed);
    fields.push({
      dirty: () => read() !== baseline && read() !== '',
      reset: () => {
        if (!pinned) write('');
        else save();
        baseline = read();
      },
    });
    return changed;
  }
  return { bind, reset: () => fields.forEach(field => field.reset()) };
}
