/** 清除后收到的离线评价只允许逐卡确认，不参与普通排程批量选择。 */
import type { LibraryConflicts } from '../../core/model';
import { t } from '../../core/i18n';
import { errorText } from '../../core/errors';
import type { ClearRatingGroup } from '../../core/model';

export function clearRatingPanel(
  host: HTMLElement,
  status: HTMLElement,
  api: LibraryConflicts = window.syncControls ?? window.reading,
) {
  let serial = 0;
  let busy = false;
  let rendered = '';
  async function refresh() {
    if (busy) return;
    const version = ++serial;
    try {
      const groups = await api.syncClearRatings();
      if (version !== serial || busy) return;
      const key = JSON.stringify(groups);
      if (key === rendered) return;
      host.replaceChildren();
      if (groups.length) {
        const heading = document.createElement('strong');
        heading.textContent = t('清除后收到的离线评价');
        host.append(heading);
        for (const group of groups) host.append(row(group));
      }
      rendered = key;
    } catch (reason) {
      if (version !== serial) return;
      status.classList.add('error');
      status.textContent = errorText(reason);
    }
  }
  function row(group: ClearRatingGroup) {
    const item = document.createElement('div');
    item.className = 'setting-row';
    const label = document.createElement('span');
    const card = group.title ? group.title + ' · ' + group.cardId : group.cardId;
    label.textContent = t('{0} · {1} 条离线评价', card, group.count);
    const hint = document.createElement('div');
    hint.className = 'preference-hint';
    hint.textContent = group.canKeep
      ? t('保留将从初始状态按顺序重算。暂不选择会继续挂起。')
      : t('评价记录不完整、存在分歧或已有后续复习，暂时无法重算。');
    label.append(hint);
    item.append(label);
    for (const choice of ['keep', 'discard'] as const) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = choice === 'keep' ? t('保留并重算') : t('舍弃评价');
      button.disabled = choice === 'keep' && !group.canKeep;
      button.onclick = async () => {
        if (busy || button.disabled) return;
        const prompt =
          choice === 'keep'
            ? t('仅保留「{0}」的 {1} 条离线评价并从头重算？', card, group.count)
            : t('舍弃「{0}」的 {1} 条离线评价？此操作无法撤销。', card, group.count);
        if (!window.confirm(prompt)) return;
        busy = true;
        serial++;
        button.disabled = true;
        status.classList.remove('error');
        try {
          await api.syncChooseRatings({
            cardId: group.cardId,
            token: group.token,
            choice,
          });
          status.textContent = choice === 'keep' ? t('已保留评价并重算排程。') : t('已舍弃离线评价。');
        } catch (reason) {
          status.classList.add('error');
          status.textContent = errorText(reason);
        } finally {
          busy = false;
          rendered = '';
          host.replaceChildren();
          await refresh();
        }
      };
      item.append(button);
    }
    return item;
  }
  return refresh;
}
