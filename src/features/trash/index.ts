/** 垃圾桶与附件管理分区：保留天数、垃圾桶清理及附件回收站弹窗。 */

import { errorText } from '../../core/errors';
import { getLocale, t } from '../../core/i18n';
import type { AssetTrashRequest, TrashRequest } from '../../core/model';
import { type StudySettings, TRASH_RETENTION_RANGE } from '../../core/settings';
import { preferenceHint } from '../../ui/preference-hint';

export const manifest = {
  id: 'trash',
  title: '垃圾桶与附件',
  publicExports: ['manifest', 'TrashHelpers', 'openAttachmentManager', 'renderTrash'],
  provides: ['TrashTab'],
  consumes: [],
  emits: [],
  listens: [],
} as const;

export type TrashHelpers = {
  hint: (text: string) => void;
  section: (name: string) => HTMLElement;
  field: (
    label: string,
    key: keyof StudySettings,
    type: 'number' | 'checkbox' | 'select' | 'text',
    options?: Array<[string, string]>,
    range?: [number, number, number],
  ) => void;
  retentionDays: () => number;
  closePreferences: () => void;
};

const formatBytes = (value: number) =>
  value >= 1024 * 1024
    ? Math.round((value / 1024 / 1024) * 10) / 10 + ' MB'
    : value >= 1024
      ? Math.round(value / 1024) + ' KB'
      : value + ' B';

export async function openAttachmentManager(): Promise<void> {
  if (document.querySelector('#attachment-manager')) return;
  const dialog = document.createElement('dialog');
  dialog.id = 'attachment-manager';
  document.body.append(dialog);
  const body = document.createElement('div');
  body.className = 'attachment-manager';
  const status = preferenceHint('');
  status.setAttribute('role', 'status');
  status.hidden = true;
  dialog.append(status, body);
  const close = () => dialog.close();
  const request: AssetTrashRequest = window.reading.request;
  let busy = false;
  let renderVersion = 0;
  const report = (message: string) => {
    status.hidden = false;
    status.textContent = message;
  };
  const fail = (reason: unknown) =>
    report(errorText(reason).replace(/^Error invoking remote method 'reading:request': Error: /, ''));
  const writeButton = (button: HTMLButtonElement) => {
    button.dataset.assetWrite = '';
    button.disabled = busy;
  };
  const mutate = async (action: () => Promise<void>) => {
    if (busy) return;
    busy = true;
    status.hidden = true;
    for (const button of body.querySelectorAll<HTMLButtonElement>('[data-asset-write]')) button.disabled = true;
    try {
      await action();
      await render();
    } catch (error) {
      fail(error);
    } finally {
      busy = false;
      for (const button of body.querySelectorAll<HTMLButtonElement>('[data-asset-write]')) button.disabled = false;
    }
  };
  const render = async () => {
    const version = ++renderVersion;
    const usage = await request('assetUsage', { limit: 200 });
    const trashed = usage.trashedItems;
    if (version !== renderVersion || !dialog.open) return;
    body.replaceChildren();
    const title = document.createElement('h3');
    title.textContent = t('附件管理');
    body.append(title);
    const stats = document.createElement('div');
    stats.className = 'asset-stats-grid';
    const statCell = (label: string, val: string) => {
      const card = document.createElement('div');
      card.className = 'asset-stat-card';
      const l = document.createElement('span');
      l.textContent = label;
      const v = document.createElement('strong');
      v.textContent = val;
      card.append(l, v);
      return card;
    };
    stats.append(
      statCell(t('全部附件'), usage.count + ' · ' + formatBytes(usage.bytes)),
      statCell(t('未引用附件'), usage.unused + ' · ' + formatBytes(usage.unusedBytes)),
      statCell(t('附件回收站'), String(trashed.length)),
    );
    body.append(stats);
    const unusedTitle = document.createElement('h4');
    unusedTitle.textContent = t('未引用附件');
    body.append(unusedTitle);
    if (!usage.items.length) {
      const empty = document.createElement('div');
      empty.className = 'ui-empty-box';
      empty.textContent = t('没有未引用附件。');
      body.append(empty);
    } else {
      const list = document.createElement('div');
      list.className = 'attachment-list';
      for (const item of usage.items) {
        const row = document.createElement('div');
        row.className = 'attachment-row';
        const name = document.createElement('span');
        name.textContent = item.filename;
        name.title = item.filename;
        const size = document.createElement('small');
        size.textContent = formatBytes(item.size);
        row.append(name, size);
        list.append(row);
      }
      body.append(list);
      const actions = document.createElement('div');
      actions.className = 'dialog-actions';
      const clean = document.createElement('button');
      clean.type = 'button';
      clean.className = 'ui-btn-warn';
      clean.textContent = t('全部移入附件回收站');
      writeButton(clean);
      clean.onclick = () => {
        if (!confirm(t('把未引用附件移到回收站？可从回收站恢复。'))) return;
        void mutate(async () => {
          const result = await request('assetTrashUnused');
          report(
            t(
              '已移入回收站 {0} 个（{1}）{2}',
              result.moved,
              formatBytes(result.bytes),
              result.missing ? t('，{0} 个文件缺失已跳过', result.missing) : '',
            ),
          );
        });
      };
      actions.append(clean);
      body.append(actions);
    }
    const trashTitle = document.createElement('h4');
    trashTitle.textContent = t('附件回收站');
    body.append(trashTitle);
    if (!trashed.length) {
      const empty = document.createElement('div');
      empty.className = 'ui-empty-box';
      empty.textContent = t('回收站是空的。');
      body.append(empty);
    } else {
      const list = document.createElement('div');
      list.className = 'attachment-list';
      for (const item of trashed) {
        const row = document.createElement('div');
        row.className = 'attachment-row';
        const name = document.createElement('span');
        name.textContent = item.filename;
        name.title = item.filename;
        const size = document.createElement('small');
        size.textContent = formatBytes(item.size);
        const restore = document.createElement('button');
        restore.type = 'button';
        restore.className = 'backup-btn-primary';
        restore.textContent = t('恢复');
        writeButton(restore);
        restore.onclick = () =>
          void mutate(async () => {
            await request('assetRestore', { id: item.id });
          });
        const purge = document.createElement('button');
        purge.type = 'button';
        purge.className = 'ui-btn-danger';
        purge.textContent = t('彻底删除');
        writeButton(purge);
        purge.onclick = () => {
          if (confirm(t('彻底删除这个附件？不可恢复。')))
            void mutate(async () => {
              await request('assetPurge', { id: item.id });
            });
        };
        row.append(name, size, restore, purge);
        list.append(row);
      }
      body.append(list);
    }
    const footer = document.createElement('div');
    footer.className = 'dialog-actions';
    const done = document.createElement('button');
    done.type = 'button';
    done.textContent = t('关闭');
    done.onclick = close;
    footer.append(done);
    body.append(footer);
  };
  const unsubscribe = window.reading.onAssetTrashChanged(() => void render().catch(fail));
  dialog.addEventListener(
    'close',
    () => {
      unsubscribe();
      dialog.remove();
    },
    { once: true },
  );
  dialog.addEventListener('cancel', event => {
    event.preventDefault();
    close();
  });
  dialog.showModal();
  await render().catch(error => {
    fail(error);
    const done = document.createElement('button');
    done.type = 'button';
    done.textContent = t('关闭');
    done.onclick = close;
    body.append(done);
  });
}

export function renderTrash(helpers: TrashHelpers): void {
  const { hint, section, field, retentionDays, closePreferences } = helpers;
  hint(t('删除的卡片先放进垃圾桶，可以恢复或彻底删除。超过保留天数后自动永久删除；启动时与每 6 小时检查一次。'));
  field(t('垃圾桶保留天数'), 'trashRetentionDays', 'number', undefined, [...TRASH_RETENTION_RANGE, 1]);
  const trashGroup = section(t('当前垃圾桶'));
  const trashCard = document.createElement('div');
  trashCard.className = 'trash-summary-card';
  const trashNote = document.createElement('div');
  trashNote.className = 'trash-summary-text';
  trashNote.textContent = t('正在统计…');
  const trashActions = document.createElement('div');
  trashActions.className = 'trash-summary-actions';
  const openButton = document.createElement('button');
  openButton.type = 'button';
  openButton.className = 'backup-btn-primary';
  openButton.textContent = t('打开垃圾桶');
  openButton.onclick = () => {
    document.querySelector<HTMLButtonElement>('#open-trash')?.click();
    closePreferences();
  };
  const cleanButton = document.createElement('button');
  cleanButton.type = 'button';
  cleanButton.textContent = t('立即清理');
  const refreshTrash = async () => {
    try {
      const items = await window.reading.request<Array<{ deletedAt: number }>>('trashList', { limit: 300 });
      trashNote.textContent = items.length
        ? t('共 ') +
          items.length +
          t(' 项，最早的删除于 ') +
          new Date(Math.min(...items.map(item => Number(item.deletedAt)))).toLocaleString(getLocale()) +
          '。'
        : t('垃圾桶是空的。');
    } catch (reason) {
      trashNote.textContent = reason instanceof Error ? reason.message : String(reason);
    }
  };
  cleanButton.onclick = () =>
    void (async () => {
      cleanButton.disabled = true;
      try {
        const trashRequest: TrashRequest = window.reading.request;
        const { purged } = await trashRequest('trashCleanup', { retentionDays: retentionDays() });
        trashNote.textContent = t('清理完成：永久删除 {0} 项。', purged);
      } catch (reason) {
        trashNote.textContent = reason instanceof Error ? reason.message : String(reason);
      } finally {
        cleanButton.disabled = false;
        void refreshTrash();
      }
    })();
  trashActions.append(openButton, cleanButton);
  trashCard.append(trashNote, trashActions);
  trashGroup.append(trashCard);
  void refreshTrash();
  hint(
    t(
      '「撤销删除」在正文没有可撤销编辑时可用 Ctrl+Z，或在垃圾桶里手动恢复。彻底删除会连同复习记录一起删除，不可恢复。',
    ),
  );
}
