/** 设备与资料库共用共享草稿。轮询不改变用户正在编辑的快照。 */
import { t } from '../../../core/i18n';
import type { LibraryEntry, LibraryShare, PairedDevice, ShareCommand } from '../../../core/model';

export function relation(rows: LibraryShare[], sharedId: string, deviceId: string) {
  const matches = rows.filter(s => s.sharedId === sharedId && s.deviceId === deviceId);
  return matches.find(s => s.status === 'accepted' || s.status === 'pending') ?? matches.at(-1);
}

export function shareStatus(row?: LibraryShare) {
  const status =
    row?.status === 'accepted'
      ? t('已授权共享')
      : row?.status === 'pending'
        ? row.direction === 'in'
          ? t('待处理邀请')
          : t('等待对端接受')
        : row?.status === 'rejected'
          ? t('邀请已拒绝')
          : row?.status === 'revoked'
            ? t('已停止共享')
            : t('未共享');
  return row?.queued ? status + ' · ' + t('等待送达') : status;
}

type Choice = {
  library: LibraryEntry;
  device: PairedDevice;
  before?: LibraryShare;
  checked: boolean;
  box: HTMLInputElement;
};
type Bridge = Pick<Window['syncOverview'], 'shares' | 'read' | 'devices'>;

export class ShareDraft {
  private pending = new Set<Choice>();
  private completed = 0;

  constructor(private rows: LibraryShare[]) {}

  option(library: LibraryEntry, device: PairedDevice, byDevice: boolean) {
    const before = relation(this.rows, library.sharedId, device.deviceId);
    const checked = before?.status === 'pending' || before?.status === 'accepted';

    const label = document.createElement('label');
    label.className = 'check-row';
    const box = document.createElement('input');
    const choice = { library, device, before, checked, box };
    box.type = 'checkbox';
    box.checked = checked;
    box.disabled =
      Boolean(before?.direction === 'in' && before.status === 'pending') ||
      (!checked && (device.paused || (byDevice && library.syncEnabled === false)));
    box.onchange = () => {
      choice.checked = box.checked;
      if (box.checked === checked) this.pending.delete(choice);
      else this.pending.add(choice);
    };
    const text = document.createElement('span');
    const title = document.createElement('b');
    title.textContent = byDevice ? library.displayName || library.name : device.name;
    const meta = document.createElement('small');
    meta.textContent = [
      byDevice ? library.sharedId : device.deviceId,
      shareStatus(before),
      device.paused ? t('已暂停') : '',
    ]
      .filter(Boolean)
      .join(' · ');
    text.append(title, meta);
    label.append(box, text);
    return label;
  }

  async save(bridge: Bridge, updateDevice?: () => Promise<unknown>) {
    const changes = [...this.pending];
    const stale = () => Error(t('共享状态已变化，请关闭后重新打开核对。'));
    try {
      if (changes.length) {
        const [[registry], devices, rows] = await Promise.all([
          bridge.read(),
          bridge.devices({ action: 'list' }),
          bridge.shares({ action: 'list' }),
        ]);
        for (const { library, device, before } of changes) {
          const current = registry.libraries.find(l => l.id === library.id && l.sharedId === library.sharedId);
          const paired = devices.paired.find(d => d.deviceId === device.deviceId);
          const row = relation(rows, library.sharedId, device.deviceId);
          if (
            !current ||
            !paired ||
            current.syncEnabled !== library.syncEnabled ||
            paired.paused !== device.paused ||
            row?.inviteId !== before?.inviteId ||
            row?.status !== before?.status ||
            row?.direction !== before?.direction
          )
            throw stale();
        }
      }
      if (updateDevice) await updateDevice();
      for (const change of changes) {
        const { library, device, checked, before } = change;
        const cmd: ShareCommand = checked
          ? {
              action: 'invite',
              sharedId: library.sharedId,
              deviceId: device.deviceId,
              expectVacant: true,
              ...(library.syncEnabled === false ? { activate: true } : {}),
            }
          : { action: 'revoke', inviteId: before!.inviteId, expected: before!.status };
        await bridge.shares(cmd);
        change.box.disabled = true;
        const status = change.box.parentElement?.querySelector('small');
        if (status) status.textContent = t('已保存');
        this.pending.delete(change);
        this.completed++;
      }
    } catch (error) {
      if (this.completed) throw Error(t('已保存 {0} 项共享更改，其余未确认。', this.completed) + ' ' + String(error));
      throw error;
    }
  }
}
