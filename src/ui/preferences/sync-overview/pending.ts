/** 展示设备已共享资料库的本机待处理队列，不推测对端缺少的文件。 */
import { t } from '../../../core/i18n';
import type { LibraryRegistry, LibraryShare, PairedDevice, SyncState } from '../../../core/model';
import { item, infoRow, actionButton } from './index';
import { relation } from './sharing';

export function pendingDetails(
  block: HTMLElement,
  device: PairedDevice,
  state: SyncState,
  shares: LibraryShare[],
  registry?: LibraryRegistry,
) {
  const line = block.querySelector('.device-pending');
  if (!line) return;
  const shared = (registry?.libraries ?? []).filter(
    lib => relation(shares, lib.sharedId, device.deviceId)?.status === 'accepted',
  );
  const shareEl = block.querySelector('.device-shares span:last-child');
  const shareText = shared.map(lib => lib.displayName || lib.name).join('\n') || t('未知');
  if (shareEl && shareEl.textContent !== shareText) shareEl.textContent = shareText;
  const rows = shared.map(lib => {
    const current = lib.id === registry?.activeId;
    const data = current
      ? state.status.pendingCountsKnown
        ? state.status
        : undefined
      : state.libraries?.find(r => r.libraryId === lib.id && r.sharedId === lib.sharedId);
    return { name: lib.displayName || lib.name, count: data?.pendingCount, bytes: data?.pendingBytes };
  });
  const format = (count?: number, bytes?: number) =>
    count == null ? t('未知') : t('{0} 条目', String(count)) + (bytes ? ' · ~' + Math.ceil(bytes / 1024) + ' KiB' : '');
  const total =
    rows.length && rows.every(r => r.count != null)
      ? format(
          rows.reduce((n, r) => n + (r.count ?? 0), 0),
          rows.reduce((n, r) => n + (r.bytes ?? 0), 0),
        )
      : t('未知');
  const show = () => {
    const modal = item('dialog', '');
    const list = item('div', '', 'block');
    for (const r of rows) list.append(infoRow(r.name, format(r.count, r.bytes)));
    list.append(item('small', rows.length ? t('本机资料库待处理队列') : t('未共享')));
    const nav = item('nav', '');
    nav.append(actionButton(t('关闭'), () => modal.close()));
    modal.append(item('h2', t('未同步的项目') + ' · ' + device.name), list, nav);
    modal.onclose = () => modal.remove();
    document.body.append(modal);
    modal.showModal();
  };
  let button = line.querySelector('button');
  if (!button) {
    button = actionButton(total, show);
    button.className = 'pending-link';
    line.lastElementChild?.replaceWith(button);
  }
  button.onclick = show;
  if (button.textContent !== total) button.textContent = total;
}
