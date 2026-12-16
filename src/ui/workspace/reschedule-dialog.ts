/** 设置保存前展示实际到期学习日变化。确认只交回当前预览的令牌。 */
import type { ConfigPreview, StudyActionContracts } from '../../core/action-contracts-study';
import { t } from '../../core/i18n';
import type { StudyRequest } from '../../core/model';

type Summary = ConfigPreview['summary'];

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text: string) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

function counts(value: Summary['total']) {
  const block = document.createElement('section');
  block.append(
    element('strong', t('参与重排 {0} 张', value.participating)),
    element('p', t('提前 {0} 张 · 延后 {1} 张 · 不变 {2} 张', value.earlier, value.later, value.unchanged)),
    element('p', t('从未来移至本学习日或更早：{0} 张', value.newlyDue)),
    element('strong', t('跳过 {0} 张', value.skipped)),
  );
  const reasons = {
    'history-gap': t('复习历史不完整'),
    'missing-fast': t('缺少 FSRS-7 快轨'),
    'invalid-state': t('记忆状态无效'),
    'invalid-interval': t('复习间隔无效'),
  };
  for (const key of Object.keys(reasons) as Array<keyof typeof reasons>) {
    if (value.reasons[key]) block.append(element('p', t('{0}：{1} 张', reasons[key], value.reasons[key])));
  }
  return block;
}

function details(request: StudyRequest, summary: Summary) {
  const group = document.createElement('details');
  group.append(element('summary', t('按牌组查看（{0}）', summary.deckCount)));
  // 仅展开后逐组补路径，不以优化样本门槛过滤空组。路径不可用时仍展示原编号。
  let index = 0;
  let loading = false;
  group.ontoggle = async () => {
    if (!group.open || loading) return;
    loading = true;
    while (group.open && group.isConnected && index < summary.decks.length) {
      const deck = summary.decks[index++]!;
      const name = element('h4', deck.deckId);
      group.append(name, counts(deck));
      try {
        const info = await request('deckConfig', { folderId: deck.deckId });
        name.textContent = info.path || info.title || deck.deckId;
      } catch {
        // 组可能已删除，确认时由服务再次校验。
      }
    }
    loading = false;
  };
  return group;
}

export function askReschedule(request: StudyRequest, summary: Summary | null, batch?: HTMLElement) {
  const dialog = document.createElement('dialog');
  dialog.className = 'reschedule-preview';
  const title = element('h3', t('重排到期日预览'));
  title.id = 'reschedule-preview-title';
  dialog.setAttribute('aria-labelledby', title.id);
  dialog.append(title);
  if (summary) {
    const body = document.createElement('div');
    body.className = 'reschedule-preview-body';
    if (batch) body.append(element('p', t('确认后按组保存参数和排程。取消则不应用本批候选。')), batch);
    body.append(
      element('p', t('涉及 {0} 个牌组，按实际到期学习日统计。', summary.deckCount)),
      counts(summary.total),
      element('p', t('到期数量不等于可出卡数量。先修未解锁、搁置等仍会限制出卡。')),
    );
    if (summary.deckCount) body.append(details(request, summary));
    dialog.append(body);
  } else {
    dialog.append(element('p', t('预览已失效，请重新预览。')));
  }
  const actions = document.createElement('div');
  actions.className = 'dialog-actions';
  const cancel = element('button', t('取消'));
  cancel.autofocus = true;
  cancel.onclick = () => dialog.close();
  const accept = element('button', summary ? t('保存并重排') : t('重新预览'));
  accept.className = 'primary';
  accept.onclick = () => dialog.close('accept');
  actions.append(cancel, accept);
  dialog.append(actions);
  document.body.append(dialog);
  return new Promise<boolean>(resolve => {
    dialog.onclose = () => {
      dialog.remove();
      resolve(dialog.returnValue === 'accept');
    };
    dialog.showModal();
  });
}

async function save<T>(
  request: StudyRequest,
  preview: () => Promise<ConfigPreview | null>,
  direct: () => Promise<T>,
  confirm: (token: string) => Promise<T>,
): Promise<T | null> {
  let plan = await preview();
  if (!plan) return direct();
  while (plan) {
    const { token, summary } = plan;
    if (!(await askReschedule(request, summary))) {
      await request('configPreviewCancel', { token });
      return null;
    }
    try {
      return await confirm(token);
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      if (!/预览已失效，请重新预览。$|Preview expired\. Please preview again\.$/u.test(message)) throw reason;
      if (!(await askReschedule(request, null))) return null;
      plan = await preview();
      // 数据已变，旧同意不能转成无预览的直接保存。
      if (!plan) throw Error(t('预览已失效，请重新预览。'));
    }
  }
  return null;
}

export function saveConfiguration(request: StudyRequest, input: StudyActionContracts['configPreview']['input']) {
  return save(
    request,
    () => request('configPreview', input),
    () => request('configSave', input),
    token => request('configConfirm', { token }),
  );
}

export function saveDeckConfiguration(
  request: StudyRequest,
  input: StudyActionContracts['deckConfigPreview']['input'],
) {
  return save(
    request,
    () => request('deckConfigPreview', input),
    () => request('deckConfigSave', input),
    token => request('deckConfigConfirm', { token }),
  );
}
