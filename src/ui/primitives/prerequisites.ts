/** 渲染卡片先修属性及添加、移除操作。 */
import { t } from '../../core/i18n';
import type { DependencyOverride, PrerequisiteChange, PrerequisiteState } from '../../core/model';

interface Actions {
  change(input: PrerequisiteChange): Promise<PrerequisiteState>;
}

export function prerequisiteSection(id: string, state: PrerequisiteState, actions: Actions): HTMLElement {
  const section = document.createElement('section');
  section.className = 'prerequisite-panel';
  section.setAttribute('aria-label', t('先修卡片'));
  const header = document.createElement('div');
  header.className = 'prerequisite-heading';
  const title = document.createElement('h4');
  title.textContent = t('先修卡片');
  const status = document.createElement('span');
  status.className = 'prerequisite-status';
  status.setAttribute('role', 'status');
  const add = document.createElement('button');
  add.type = 'button';
  add.textContent = t('添加先修子卡片');
  header.append(title, status, add);
  const list = document.createElement('ul');
  list.className = 'prerequisite-list';
  const feedback = document.createElement('p');
  feedback.className = 'prerequisite-error';
  feedback.setAttribute('role', 'alert');
  feedback.hidden = true;
  section.append(header, list, feedback);
  let busy = false,
    choosing = false;

  const fail = (error: unknown) => {
    feedback.textContent = error instanceof Error ? error.message : String(error);
    feedback.hidden = false;
  };
  const change = async (prerequisiteId: string, mode: DependencyOverride, expected: DependencyOverride) => {
    if (busy) return;
    busy = true;
    feedback.hidden = true;
    try {
      state = await actions.change({ id, prerequisiteId, mode, expected });
      render();
    } catch (error) {
      fail(error);
    } finally {
      busy = false;
    }
  };
  const render = () => {
    status.textContent = state.blocked ? t('等待先修') : t('未锁定');
    status.hidden = !state.cards.length;
    status.classList.toggle('is-blocked', state.blocked);
    list.replaceChildren();
    if (!state.cards.length) {
      const empty = document.createElement('li');
      empty.className = 'prerequisite-empty';
      empty.textContent = t('无先修卡片');
      list.append(empty);
    }
    for (const card of state.cards) {
      const row = document.createElement('li');
      row.className = 'prerequisite-row';
      const name = document.createElement('span');
      name.className = 'prerequisite-name';
      name.textContent = card.title;
      name.title = card.title;
      const detail = document.createElement('span');
      detail.className = 'prerequisite-detail';
      detail.textContent = card.blocked ? t('等待上游先修') : card.mastered ? t('已掌握') : t('未掌握');
      const action = document.createElement('button');
      action.type = 'button';
      action.textContent = t('移除');
      action.setAttribute('aria-label', action.textContent + ' ' + card.title);
      action.onclick = () => void change(card.id, null, card.mode);
      row.append(name, detail, action);
      list.append(row);
    }
  };
  add.onclick = () => {
    if (busy || choosing) return;
    choosing = true;
    add.disabled = true;
    void window.reading
      .pickCard({ sourceId: id, kind: 'memory', scope: 'all', cardKind: 'cloze' })
      .then(async target => {
        if (target && section.isConnected && !state.cards.some(card => card.id === target))
          await change(target, 'require', null);
      })
      .catch(fail)
      .finally(() => {
        choosing = false;
        add.disabled = false;
      });
  };
  render();
  return section;
}
