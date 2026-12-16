/** 模态输入与删除确认对话框控制器。 */
import { t } from '../../core/i18n';

export type AskFn = (
  heading: string,
  initial: string,
  description?: string,
  options?: { acceptLabel?: string; onDontAsk?: () => Promise<void> },
) => Promise<string | null>;

export function createAskDialog(getElement: <T extends HTMLElement = HTMLElement>(id: string) => T): AskFn {
  const prompt = getElement<HTMLDialogElement>('prompt');
  return async function ask(heading, initial, description, options) {
    getElement('prompt-title').textContent = heading;
    const text = getElement('prompt-text');
    text.textContent = description || '';
    text.hidden = !description;
    const input = getElement<HTMLInputElement>('prompt-input');
    input.value = initial;
    input.hidden = !!description;
    input.required = !description;
    const dontAskRow = getElement('prompt-dont-ask-row');
    const dontAsk = getElement<HTMLInputElement>('prompt-dont-ask');
    dontAskRow.hidden = !options?.onDontAsk;
    dontAsk.checked = false;
    const accept = getElement<HTMLButtonElement>('prompt-accept');
    accept.textContent = options?.acceptLabel ?? (description ? t('删除') : t('确定'));
    input.onkeydown = event => {
      if (event.isComposing || event.key !== 'Enter') return;
      event.preventDefault();
      accept.click();
    };
    prompt.returnValue = '';
    prompt.showModal();
    if (!description) {
      input.focus();
      input.select();
    }
    return new Promise(resolve =>
      prompt.addEventListener(
        'close',
        () => {
          const accepted = prompt.returnValue === 'accept';
          const value = accepted ? (description ? 'confirmed' : input.value.trim() || null) : null;
          if (accepted && options?.onDontAsk && dontAsk.checked) {
            void options.onDontAsk().finally(() => resolve(value));
          } else {
            resolve(value);
          }
        },
        { once: true },
      ),
    );
  };
}
