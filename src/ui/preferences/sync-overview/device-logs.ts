/** 同步管理窗口的本机设备指标与事件日志列表渲染模块。 */
import { t } from '../../../core/i18n';
import type { DeviceOverview, SyncRates, SyncState } from '../../../core/model';
import type { SyncWidgets } from './index';
import { elapsed, eventRows, rates, timestamp } from './model';

function el(id: string) {
  const e = document.getElementById(id);
  if (!e) throw Error(id);
  return e;
}

function item<K extends keyof HTMLElementTagNameMap>(tag: K, text: string, className = '') {
  const e = document.createElement(tag);
  e.textContent = text;
  e.className = className;
  return e;
}

function row(label: string, value: string) {
  const line = item('div', '', 'row');
  line.append(item('span', label), item('span', value));
  return line;
}

function put(id: string, text: string) {
  const node = el(id);
  if (node.textContent !== text) node.textContent = text;
}

/** 窗口内没有任何样本时显示占位符，有样本才显示方向速率，不把未测到折成零流量。 */
export function trafficText(sample?: SyncRates) {
  return sample?.down == null && sample?.up == null ? '—' : rates(sample);
}

export function createDeviceAndLogsRenderer(
  change: (work: () => Promise<unknown>) => Promise<boolean>,
  connectionTest: SyncWidgets['connectionTest'],
) {
  let metricsStamp = '';
  let logStamp = '';

  function renderDevice(state: SyncState, devices: DeviceOverview) {
    const { status, config } = state;
    const port = state.port ?? config.port;
    const addr =
      state.listening === false ? '' : state.addresses?.map(a => a.kind + ' · ' + a.address + ':' + port).join('\n');
    const stamp = JSON.stringify([
      state.deviceId,
      state.deviceName,
      state.listening,
      port,
      devices.discovering,
      addr,
      status.version,
    ]);
    if (stamp !== metricsStamp) {
      const content = el('device');
      put('device-name', state.deviceName || '—');
      content.replaceChildren(row(t('设备标识'), state.deviceId));
      const link = row(t('同步正文速率（近 5 秒）'), '');
      link.lastElementChild!.id = 'rates';
      const up = row(t('运行时间'), '');
      up.lastElementChild!.id = 'uptime';
      const listenRow = row(t('监听端口'), state.listening === false ? t('未监听') : String(port));
      if (state.listening === false) (listenRow.lastElementChild as HTMLElement).dataset.state = 'warning';
      content.append(link, listenRow);
      if (addr) {
        const addresses = row(t('本机地址'), addr);
        addresses.classList.add('local-addresses');
        content.append(addresses);
      }
      const discoveryRow = row(t('局域网发现'), devices.discovering ? t('已启用') : t('未启用'));
      (discoveryRow.lastElementChild as HTMLElement).dataset.state = devices.discovering ? 'ok' : 'warning';
      content.append(discoveryRow, up, row(t('版本'), status.version ?? '—'));
      metricsStamp = stamp;
    }
    put('rates', trafficText(state.traffic));
    put('uptime', state.uptime == null ? '—' : elapsed(state.uptime));
    const connectionsEl = document.getElementById('connections');
    if (connectionsEl) connectionsEl.replaceChildren();
  }

  function renderLogs(snapshot: SyncState) {
    const events = snapshot.logs ?? eventRows(snapshot, false);
    const stamp = JSON.stringify(events);
    if (stamp === logStamp) return;
    for (const id of ['changes', 'events']) {
      const rows = id === 'changes' ? events.filter(e => e.ok && e.changed) : events;
      const list = rows.map(log => {
        const block = item('div', '', 'block log');
        block.dataset.state = log.ok ? 'ok' : 'error';
        block.append(
          item('b', [log.library, log.peer].filter(Boolean).join(' · ')),
          item('small', timestamp(log.at) + ' · ' + Math.max(0, log.ms) + ' ms'),
          item('div', log.message),
        );
        return block;
      });
      put(id + 'Title', (id === 'changes' ? t('最近更改') : t('事件日志')) + ' (' + list.length + ')');
      el(id).replaceChildren(...(list.length ? list : [item('div', t('暂无记录'), 'block muted')]));
    }
    logStamp = stamp;
  }

  return { renderDevice, renderLogs };
}
