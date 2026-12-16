/** 加入复习前对存在原有记忆数据的卡片询问保留或重置。 */
import { t } from '../../core/i18n';
import type { StudyRequest } from '../../core/model';

export type EnrollmentMemoryChoice = 'preserve' | 'new';
export type EnrollmentDecision = { cancel: boolean; decisions: Record<string, EnrollmentMemoryChoice> };

export function chooseEnrollmentMemoryDialog(
  total: number,
  needChoice: number,
): Promise<EnrollmentMemoryChoice | 'cancel'> {
  return new Promise(resolve => {
    const dialog = document.createElement('dialog');
    dialog.id = 'enroll-memory-dialog';
    dialog.className = 'enroll-memory-dialog';
    const title = document.createElement('h3');
    title.textContent = t('加入复习：选择记忆数据');
    const description = document.createElement('p');
    description.id = 'enroll-memory-summary';
    description.textContent = t(
      '共 {0} 张卡片，其中 {1} 张存在可延续的原有记忆数据，请选择处理方式：',
      total,
      needChoice,
    );
    const actions = document.createElement('div');
    actions.className = 'dialog-actions';
    const add = (label: string, value: EnrollmentMemoryChoice | 'cancel', id: string, primary = false) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.id = id;
      button.dataset.memoryChoice = value;
      button.textContent = t(label);
      if (primary) button.className = 'primary';
      button.onclick = () => {
        dialog.returnValue = value;
        dialog.close();
      };
      actions.append(button);
    };
    add('保留原有记忆数据', 'preserve', 'enroll-memory-preserve', true);
    add('重置卡片复习数据', 'new', 'enroll-memory-reset');
    add('取消', 'cancel', 'enroll-memory-cancel');
    dialog.append(title, description, actions);
    dialog.addEventListener(
      'cancel',
      event => {
        event.preventDefault();
        dialog.returnValue = 'cancel';
        dialog.close();
      },
      { once: true },
    );
    dialog.addEventListener(
      'close',
      () => {
        const value = dialog.returnValue;
        dialog.remove();
        resolve(value === 'preserve' || value === 'new' ? value : 'cancel');
      },
      { once: true },
    );
    document.body.append(dialog);
    dialog.showModal();
  });
}

export async function resolveEnrollmentMemory(
  studyRequest: StudyRequest,
  ids: string[],
): Promise<EnrollmentDecision> {
  const preview = await studyRequest('previewStudyEnrollment', { ids });
  if (!preview.needChoice) return { cancel: false, decisions: {} };
  const choice = await chooseEnrollmentMemoryDialog(preview.total, preview.needChoice);
  if (choice === 'cancel') return { cancel: true, decisions: {} };
  const decisions: Record<string, EnrollmentMemoryChoice> = {};
  for (const id of preview.choiceIds) decisions[id] = choice;
  return { cancel: false, decisions };
}
