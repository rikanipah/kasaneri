/** 同步设置：顶部启停与全量修复，下方为连接参数。 */
import { errorText } from '../../core/errors';
import { t } from '../../core/i18n';
import { preferenceHint } from '../../ui/preference-hint';
import type { SyncDraft, SyncPanelState, SyncStatus } from './panel-state';
export type SyncPanelDeps = {
  hint: (text: string) => void;
  section: (name: string) => HTMLElement;
};
export function renderSync(host: HTMLElement, state: SyncPanelState, deps: SyncPanelDeps): void {
  const initialSync = state.status;
  if (!initialSync) {
    deps.hint(t('读取同步设置失败，点击「同步」重试。'));
    return;
  }
  const { section, hint } = deps;

  const feedback = preferenceHint('');
  feedback.hidden = true;
  host.append(feedback);

  const isActive = () => host.isConnected && Boolean(host.closest('dialog')?.open);
  let version = 0;
  const update = async <T>(action: (isCurrent: () => boolean) => Promise<T>): Promise<T> => {
    const currentVersion = ++version;
    return await action(() => isActive() && currentVersion === version);
  };

  // 分隔线上方：暂停同步/恢复同步一体按钮 + 全量同步内容
  const topActions = document.createElement('div');
  topActions.className = 'sync-status-row';
  const toggleBtn = document.createElement('button');
  toggleBtn.type = 'button';
  const fullBtn = document.createElement('button');
  fullBtn.type = 'button';
  fullBtn.textContent = t('全量同步内容');
  const fullConfirm = document.createElement('div');
  fullConfirm.className = 'sync-status-row';
  fullConfirm.hidden = true;
  const fullWarn = preferenceHint(t('会扫描本机全部卡片、为缺失的卡片补建内容版本，然后立刻同步一轮。'));
  const fullCancel = document.createElement('button');
  fullCancel.type = 'button';
  fullCancel.textContent = t('取消');
  const fullAccept = document.createElement('button');
  fullAccept.type = 'button';
  fullAccept.textContent = t('确定');
  fullConfirm.append(fullWarn, fullCancel, fullAccept);
  topActions.append(toggleBtn, fullBtn);
  host.append(topActions, fullConfirm);

  let enabled = initialSync.config.enabled ?? state.draft.startEnabled;
  const renderTopControls = (next?: SyncStatus) => {
    if (next) enabled = next.config.enabled ?? next.config.startEnabled;
    toggleBtn.textContent = enabled ? t('暂停同步') : t('恢复同步');
    fullBtn.disabled = !enabled || Boolean(next?.status.running);
    if (fullBtn.disabled) fullConfirm.hidden = true;
  };
  renderTopControls(initialSync);

  const apply = async (
    changes: Partial<SyncDraft> & { passphrase?: string; name?: string } = {},
  ): Promise<boolean | undefined> =>
    update(async () => {
      try {
        const next = await (window.syncControls ?? window.reading).syncConfigure({
          port: state.draft.port,
          ...changes,
        });
        if (!isActive()) return true;
        state.draft = next.config;
        state.hasPassphrase = Boolean(next.hasPassphrase);
        state.name = next.deviceName || '';
        renderKeyStatus();
        renderTopControls(next);
        renderAddresses(next);
        return true;
      } catch (reason) {
        feedback.hidden = false;
        feedback.textContent = errorText(reason);
      }
    });

  toggleBtn.onclick = async () => {
    toggleBtn.disabled = true;
    feedback.hidden = true;
    try {
      const nextEnabled = !enabled;
      await apply({ enabled: nextEnabled, startEnabled: nextEnabled });
    } finally {
      toggleBtn.disabled = false;
    }
  };
  fullBtn.onclick = () => {
    fullConfirm.hidden = false;
  };
  fullCancel.onclick = () => {
    fullConfirm.hidden = true;
  };
  fullAccept.onclick = async () => {
    fullConfirm.hidden = true;
    if (fullBtn.disabled) return;
    fullBtn.disabled = toggleBtn.disabled = true;
    feedback.hidden = true;
    try {
      const next = await (window.syncControls ?? window.reading).syncFullContent();
      if (!isActive()) return;
      renderTopControls(next);
      const captured = next.prepared?.captured ?? 0;
      feedback.hidden = false;
      feedback.textContent = captured
        ? t('已补建 {0} 张卡片的内容版本并完成一轮同步。', captured)
        : t('全部卡片内容均已有版本记录，已完成一轮同步。');
    } catch (reason) {
      if (!isActive()) return;
      feedback.hidden = false;
      feedback.textContent = errorText(reason);
    } finally {
      toggleBtn.disabled = false;
      fullBtn.disabled = !enabled;
    }
  };

  // 连接配置
  const connection = section(t('连接设置'));

  const portRow = document.createElement('label');
  portRow.className = 'setting-row';
  const portText = document.createElement('span');
  portText.textContent = t('监听端口');
  const port = document.createElement('input');
  port.type = 'number';
  port.value = String(state.draft.port);
  port.setAttribute('aria-label', t('监听端口'));
  port.onchange = () => {
    state.draft.port = Math.max(1024, Math.min(65535, Math.floor(Number(port.value) || 38641)));
    port.value = String(state.draft.port);
    void apply();
  };
  portRow.append(portText, port);
  connection.append(portRow);

  const keyRow = document.createElement('div');
  keyRow.className = 'setting-row';
  const keyText = document.createElement('label');
  keyText.textContent = t('同步口令');
  keyText.htmlFor = 'sync-passphrase';
  const key = document.createElement('input');
  key.type = 'password';
  key.id = 'sync-passphrase';
  key.onchange = () => {
    const passphrase = key.value;
    if (passphrase) {
      key.value = '';
      void apply({ passphrase });
    }
  };
  const clearKey = document.createElement('button');
  clearKey.type = 'button';
  clearKey.textContent = t('清除口令');
  clearKey.onclick = () => void apply({ passphrase: '' });
  const renderKeyStatus = (): void => {
    key.placeholder = state.hasPassphrase ? t('已保存，输入可更换') : t('两端填写相同口令');
    clearKey.hidden = !state.hasPassphrase;
  };
  renderKeyStatus();
  const keyControls = document.createElement('span');
  keyControls.className = 'sync-key-controls';
  keyControls.append(key, clearKey);
  keyRow.append(keyText, keyControls);
  connection.append(keyRow);

  const nameRow = document.createElement('label');
  nameRow.className = 'setting-row';
  const nameText = document.createElement('span');
  nameText.textContent = t('本机设备名');
  const deviceNameInput = document.createElement('input');
  deviceNameInput.type = 'text';
  deviceNameInput.placeholder = t('例如：台式机');
  deviceNameInput.value = state.name || '';
  deviceNameInput.setAttribute('aria-label', t('本机设备名'));
  deviceNameInput.onchange = () => void apply({ name: deviceNameInput.value.trim() });
  nameRow.append(nameText, deviceNameInput);
  connection.append(nameRow);

  const addressBox = document.createElement('div');
  addressBox.className = 'sync-address-box';
  const addressTitle = document.createElement('p');
  addressTitle.className = 'preference-hint';
  addressTitle.textContent = t('本机地址（把其中一条填到另一台机器的「对端」里）：');
  const addressList = document.createElement('div');
  addressList.className = 'sync-addresses';
  addressBox.append(addressTitle, addressList);
  connection.append(addressBox);

  const renderAddresses = (next: SyncStatus): void => {
    const addresses: Array<{ address: string; kind: string }> = next.addresses || [];
    const listenPort = next.port || next.config.port;
    const rows = addresses.map(item => {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'sync-address';
      const address = item.address + ':' + listenPort;
      row.textContent = address + '（' + item.kind + '）';
      row.title = t('点击复制');
      row.onclick = () => {
        void navigator.clipboard.writeText(address);
        row.textContent = t('已复制 {0}', address);
      };
      return row;
    });
    addressList.replaceChildren(...(rows.length ? rows : [preferenceHint(t('没有检测到可用网卡地址。'))]));
  };
  renderAddresses(initialSync);

  hint(t('使用可信局域网或 Tailscale 连接，两端填写相同口令并互相添加对端地址。开启后每 60 秒静默同步。'));
}
