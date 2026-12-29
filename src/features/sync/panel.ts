/** 同步设置：顶部启停与全量修复，下方为连接参数。 */
import { errorText } from '../../core/errors';
import { t } from '../../core/i18n';
import { preferenceHint } from '../../ui/preference-hint';
import type { SyncDraft, SyncPanelState, SyncStatus } from './panel-state';
export type SyncPanelDeps = {
  hint: (text: string) => void;
  section: (name: string) => HTMLElement;
};
export function renderSync(
  host: HTMLElement,
  state: SyncPanelState,
  deps: SyncPanelDeps,
): ((next: SyncStatus) => void) | undefined {
  const initialSync = state.status;
  if (!initialSync) {
    deps.hint(t('读取同步设置失败，点击「同步」重试。'));
    return;
  }
  const { section } = deps;

  const feedback = preferenceHint('');
  feedback.hidden = true;
  host.append(feedback);

  const isActive = () => host.isConnected && Boolean(host.closest('dialog')?.open);
  let version = 0;
  const update = async <T>(action: (isCurrent: () => boolean) => Promise<T>): Promise<T> => {
    const currentVersion = ++version;
    return await action(() => isActive() && currentVersion === version);
  };

  // 分隔线上方：全量同步内容（暂停/恢复同步已移至主界面「同步设置」左侧）
  const topActions = document.createElement('div');
  topActions.className = 'sync-status-row';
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
  topActions.append(fullBtn);
  host.append(topActions, fullConfirm);

  let changing = false;
  let enabled = initialSync.config.enabled ?? state.draft.startEnabled;
  const renderTopControls = (next?: SyncStatus) => {
    if (next) enabled = next.config.enabled ?? next.config.startEnabled;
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
        if (typeof next.passphrase === 'string') state.passphrase = next.passphrase;
        state.name = next.deviceName || '';
        renderKeyStatus();
        renderTopControls(next);
        return true;
      } catch (reason) {
        feedback.hidden = false;
        feedback.textContent = errorText(reason);
      }
    });

  fullBtn.onclick = () => {
    fullConfirm.hidden = false;
  };
  fullCancel.onclick = () => {
    fullConfirm.hidden = true;
  };
  fullAccept.onclick = async () => {
    fullConfirm.hidden = true;
    if (fullBtn.disabled) return;
    changing = true;
    fullBtn.disabled = true;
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
      changing = false;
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
  key.value = state.passphrase;
  key.onchange = () => {
    void apply({ passphrase: key.value });
  };
  let keyVisible = false;
  const eyeBtn = document.createElement('button');
  eyeBtn.type = 'button';
  eyeBtn.className = 'sync-eye-btn';
  const renderEye = () => {
    key.type = keyVisible ? 'text' : 'password';
    const label = keyVisible ? t('隐藏口令') : t('显示口令');
    eyeBtn.title = label;
    eyeBtn.setAttribute('aria-label', label);
    eyeBtn.setAttribute('aria-pressed', String(keyVisible));
    eyeBtn.innerHTML = keyVisible
      ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M17.94 17.94A10.94 10.94 0 0 1 12 20C5 20 1 12 1 12a21.77 21.77 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a21.8 21.8 0 0 1-2.16 3.19M1 1l22 22"/><path d="M10.58 10.58a2 2 0 0 0 2.83 2.83"/></svg>'
      : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></svg>';
  };
  eyeBtn.onclick = () => {
    keyVisible = !keyVisible;
    renderEye();
  };
  renderEye();
  const clearKey = document.createElement('button');
  clearKey.type = 'button';
  clearKey.textContent = t('清除口令');
  clearKey.onclick = () => {
    key.value = '';
    void apply({ passphrase: '' });
  };
  const renderKeyStatus = (): void => {
    key.value = state.passphrase;
    key.placeholder = t('可留空；若填写，两端须保持一致');
    clearKey.hidden = !state.hasPassphrase;
  };
  renderKeyStatus();
  const keyControls = document.createElement('span');
  keyControls.className = 'sync-key-controls';
  keyControls.append(key, eyeBtn, clearKey);
  keyRow.append(keyText, keyControls);
  connection.append(keyRow);

  const nameRow = document.createElement('label');
  nameRow.className = 'setting-row';
  const nameText = document.createElement('span');
  nameText.textContent = t('本机设备名');
  const deviceNameInput = document.createElement('input');
  deviceNameInput.type = 'text';
  deviceNameInput.value = state.name || '';
  deviceNameInput.setAttribute('aria-label', t('本机设备名'));
  deviceNameInput.onchange = () => void apply({ name: deviceNameInput.value.trim() });
  nameRow.append(nameText, deviceNameInput);
  connection.append(nameRow);

  // 概览刷新只更新按钮，保留端口、设备名称和口令草稿。
  return next => {
    if (isActive() && !changing) renderTopControls(next);
  };
}
