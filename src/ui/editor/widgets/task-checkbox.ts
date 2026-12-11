/** 任务复选框挂件：点击切换源码中的 [x]/[ ] 标记。 */
import { t } from '../../../core/i18n';
import { WidgetType } from '@codemirror/view';

export class TaskCheckbox extends WidgetType {
  constructor(
    readonly from: number,
    readonly checked: boolean,
    readonly readOnly: boolean,
  ) {
    super();
  }

  eq(other: TaskCheckbox): boolean {
    return this.from === other.from && this.checked === other.checked && this.readOnly === other.readOnly;
  }

  toDOM(view: import('@codemirror/view').EditorView): HTMLElement {
    const checkbox = view.dom.ownerDocument.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'md-task-checkbox';
    checkbox.checked = this.checked;
    checkbox.disabled = this.readOnly;
    checkbox.setAttribute('aria-label', t(this.checked ? '已完成任务' : '未完成任务'));
    checkbox.addEventListener('mousedown', event => event.preventDefault());
    checkbox.addEventListener('change', () => {
      if (view.state.readOnly) return;
      view.dispatch({
        changes: { from: this.from + 1, to: this.from + 2, insert: checkbox.checked ? 'x' : ' ' },
        userEvent: 'input.task',
      });
    });
    return checkbox;
  }
}
