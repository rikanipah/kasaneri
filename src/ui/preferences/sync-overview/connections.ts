/** 配对设备列表头控制与严格四态设备状态收敛辅助。 */
import { getLocale, t } from '../../../core/i18n';
import type { PairedDevice, SyncState } from '../../../core/model';
import { el, item } from './index';
import { deviceStatus, type Status } from './model';

type Change = (run: () => Promise<unknown>) => Promise<boolean>;

export function statRow(label: string, value: string, path: string, cls = '') {
  const line = item('div', '', 'row device-stat' + (cls ? ' ' + cls : ''));
  const title = item('span', label);
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const shape = document.createElementNS(svg.namespaceURI, 'path');
  shape.setAttribute('d', path);
  svg.append(shape);
  title.prepend(svg);
  line.append(title, item('span', value));
  return line;
}

export function toggleText(resume: boolean) {
  return resume ? (getLocale() === 'en' ? 'Resume' : t('恢复')) : t('暂停');
}

/** 本机对该设备的未同步进度：来自 gapSummary 的待发送差额，未知不折零。 */
export function deviceGapProgress(state: SyncState, device: PairedDevice): string | undefined {
  const summary = state.status.gapSummary;
  if (!summary || !Array.isArray(summary.devices)) return undefined;
  const gap = summary.devices.find(row => row.deviceId === device.deviceId);
  const known =
    !!gap &&
    !gap.unknown &&
    gap.comparable &&
    typeof gap.pendingSend === 'number' &&
    Number.isFinite(gap.pendingSend) &&
    gap.pendingSend >= 0;
  if (!known) return t('未同步') + ' ' + t('未知');
  const pendingSend = gap.pendingSend as number;
  return pendingSend > 0 ? t('未同步 {0} 项', String(pendingSend)) : t('已同步');
}

/** 严格收敛设备卡片头部状态为四态：已连接 / 未连接 / 同步中 / 已暂停；已连接与未连接附未同步进度。 */
export function deviceHeaderStatus(
  state: SyncState,
  device: PairedDevice,
  now = Date.now(),
  byAddress = new Map(state.status.peers?.map(peer => [peer.address, peer])),
): Status {
  if (device.paused || state.paused) {
    return { state: 'off', title: getLocale() === 'en' ? 'Paused' : t('已暂停') };
  }
  if (
    state.status.running &&
    state.status.activePeer &&
    Number(state.status.transfers) > 0 &&
    device.addresses.includes(state.status.activePeer)
  ) {
    return { state: 'running', title: t('同步中') };
  }
  const base = deviceStatus(state, device, now, byAddress);
  const progress = deviceGapProgress(state, device);
  const suffix = progress ? ' · ' + progress : '';
  if (base.state === 'ok') return { state: 'ok', title: t('已连接') + suffix };
  return { state: base.state === 'warning' ? 'warning' : 'off', title: t('未连接') + suffix, tone: 'info' };
}

/** 根据在线探测结果格式化对端待发送 / 待应用计数，未在线或对端未上报时返回「未知」。 */
export function remotePendingText(device: PairedDevice, state: SyncState, now = Date.now()): string {
  if (device.paused || state.paused) return t('未知');
  const latest = (device.probes ?? [])
    .filter(p => p.ok && p.pendingSend != null && p.pendingApply != null && now - p.at < 600000)
    .sort((a, b) => b.at - a.at)[0];
  return latest ? `${latest.pendingSend} / ${latest.pendingApply}` : t('未知');
}

export function updateDevicesHeader(paired: PairedDevice[], change: Change) {
  const count = paired.length;
  el('pairedTitle').textContent = t('设备') + ' (' + count + ')';
  el('emptyDevices').textContent = t('暂无设备。');
  el('emptyDevices').hidden = count > 0;
  const toggle = el('devicesToggle') as HTMLButtonElement;
  const resume = count > 0 && paired.every(d => d.paused);
  toggle.textContent = resume ? t('全部恢复') : t('全部暂停');
  toggle.hidden = !count;
  toggle.disabled = !count;
  toggle.onclick = async () => {
    const error = el('deviceError');
    error.textContent = '';
    const nextPaused = !resume;
    try {
      const changed = await change(async () => {
        const failures: string[] = [];
        for (const device of paired) {
          if (device.paused === nextPaused) continue;
          try {
            await window.syncOverview.devices({ action: nextPaused ? 'pause' : 'resume', deviceId: device.deviceId });
          } catch (reason) {
            failures.push(device.name + ' · ' + (String(reason).split('Error: ').pop() || String(reason)));
          }
        }
        if (failures.length) throw Error(t('未能更新以下设备：{0}', failures.join(' / ')));
      });
      if (!changed) error.textContent = t('正在核对…');
    } catch (reason) {
      error.textContent = String(reason).split('Error: ').pop() || String(reason);
    }
  };
}
