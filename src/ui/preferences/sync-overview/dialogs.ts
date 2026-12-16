/** 同步管理窗口标签页弹窗：Syncthing 风格的编辑资料库（常规/共享/高级）与添加设备页签切换。 */
import { t } from '../../../core/i18n';
import type { DeviceOverview, LibraryRegistry, LibraryShare, ShareCommand, SyncState } from '../../../core/model';
import { actionButton, el, item, type LibraryView, type ManagerAction } from './index';

export interface LibraryModalContext {
  registry: LibraryRegistry;
  state: SyncState;
  devices: DeviceOverview;
  shares: LibraryShare[];
  view: LibraryView;
}

export interface LibraryModalActions {
  manage: (command: ManagerAction) => void;
  setEnabled: (id: string, enabled: boolean) => void;
  share: (command: ShareCommand) => void;
  conflicts: () => void;
}

export function bindTabs(container: HTMLElement): (name: string) => void {
  const buttons = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  const panels = [...container.querySelectorAll<HTMLElement>('[role="tabpanel"]')];
  const activate = (name: string) => {
    for (const btn of buttons) {
      const active = btn.dataset.tab === name;
      btn.setAttribute('aria-selected', String(active));
      btn.tabIndex = active ? 0 : -1;
    }
    for (const panel of panels) {
      panel.hidden = panel.dataset.panel !== name;
    }
  };
  for (const btn of buttons) {
    btn.onclick = () => {
      if (btn.dataset.tab) activate(btn.dataset.tab);
    };
  }
  return activate;
}

export function createLibraryModal(actions: LibraryModalActions) {
  const modal = document.querySelector<HTMLDialogElement>('#libraryModal')!;
  const activateTab = bindTabs(modal);
  let activeLibraryId: string | null = null;
  let lastContext: LibraryModalContext | null = null;

  el('libTabGeneral').textContent = t('常规');
  el('libTabSharing').textContent = t('共享');
  el('libTabAdvanced').textContent = t('高级');
  el('libNameLabel').textContent = t('资料库名称');
  el('libNameHint').textContent = t('在「管理资料库…」中重命名或切换资料库。');
  el('libIdLabel').textContent = t('资料库标识');
  el('libIdHint').textContent = t('所有同步设备上该标识必须一致。');
  el('libPathLabel').textContent = t('资料库路径');
  el('libPathHint').textContent = t('本地计算机上资料库的存储目录。');
  el('libCopyId').textContent = t('复制标识');
  el('libModalClose').textContent = t('关闭');
  el('libModalClose').onclick = () => modal.close();
  el('libCopyId').onclick = async () => {
    const value = (el('libIdInput') as HTMLInputElement).value;
    if (!value) return;
    await navigator.clipboard?.writeText(value).catch(() => {});
    el('libCopyId').textContent = t('已复制');
    window.setTimeout(() => {
      el('libCopyId').textContent = t('复制标识');
    }, 1500);
  };
  modal.addEventListener('close', () => {
    activeLibraryId = null;
  });

  function render(ctx: LibraryModalContext) {
    lastContext = ctx;
    const { view, devices, shares } = ctx;
    const { entry, paused, globalPause, disabled } = view;
    el('libModalTitle').textContent = `${t('编辑资料库')} (${entry.name})`;
    (el('libNameInput') as HTMLInputElement).value = entry.name;
    (el('libIdInput') as HTMLInputElement).value = entry.sharedId;
    (el('libPathInput') as HTMLInputElement).value = entry.path ?? t('默认位置');

    const byDevice = new Map<string, LibraryShare>();
    for (const share of shares) {
      if (share.sharedId !== entry.sharedId) continue;
      const prior = byDevice.get(share.deviceId);
      if (prior?.status !== 'pending' && prior?.status !== 'accepted') byDevice.set(share.deviceId, share);
    }
    const shareHost = el('libModalShares');
    if (!devices.paired.length) {
      shareHost.replaceChildren(item('p', t('暂无已配对设备，请先在右侧添加远程设备。'), 'muted'));
    } else {
      const nodes = devices.paired.map(d => {
        const current = byDevice.get(d.deviceId);
        const inbound = current?.direction === 'in' && current.status === 'pending';
        const checked = current?.status === 'accepted' || current?.status === 'pending';
        const label = document.createElement('label');
        label.className = 'check-row';
        const toggle = document.createElement('input');
        toggle.type = 'checkbox';
        toggle.checked = checked;
        toggle.disabled = inbound || (!checked && (d.paused || entry.syncEnabled === false));
        toggle.onchange = () => {
          toggle.checked = checked;
          if (checked && current) actions.share({ action: 'revoke', inviteId: current.inviteId });
          else actions.share({ action: 'invite', deviceId: d.deviceId, sharedId: entry.sharedId });
        };
        const statusText =
          current?.status === 'pending'
            ? inbound
              ? t('待处理邀请')
              : t('等待对端接受')
            : current?.status === 'accepted'
              ? t('已授权共享')
              : current?.status === 'rejected'
                ? t('邀请已拒绝')
                : current?.status === 'revoked'
                  ? t('已停止共享')
                  : '';
        const meta = [statusText, current?.queued ? t('等待送达') : '', d.paused ? t('已暂停') : '']
          .filter(Boolean)
          .join(' · ');
        const textWrap = item('span', '');
        textWrap.append(item('b', d.name), item('small', `${d.deviceId.slice(0, 12)}…${meta ? ' · ' + meta : ''}`));
        label.append(toggle, textWrap);
        return label;
      });
      shareHost.replaceChildren(...nodes);
    }

    const adv = el('libModalAdvanced');
    const col1 = item('div', '', 'adv-col');
    const enableLabel = document.createElement('label');
    enableLabel.className = 'check-row';
    const enableBox = document.createElement('input');
    enableBox.type = 'checkbox';
    enableBox.checked = !disabled;
    enableBox.onchange = () => actions.setEnabled(entry.id, disabled);
    const enableText = item('span', '');
    enableText.append(
      item('b', disabled ? t('启用此库同步') : t('同步控制')),
      item('small', t('勾选后参与局域网同步与后台同步；取消后仅本地使用。')),
    );
    enableLabel.append(enableBox, enableText);

    const pauseLabel = document.createElement('label');
    pauseLabel.className = 'check-row';
    const pauseBox = document.createElement('input');
    pauseBox.type = 'checkbox';
    pauseBox.checked = Boolean(paused);
    pauseBox.disabled = Boolean(globalPause || disabled || !view.ready);
    pauseBox.onchange = () => actions.manage({ action: paused ? 'resume' : 'pause', libraryId: entry.id });
    const pauseText = item('span', '');
    pauseText.append(
      item('b', paused ? t('恢复同步') : t('暂停')),
      item('small', t('临时挂起该库的拉取与推送，不丢失已建立的共享关系。')),
    );
    pauseLabel.append(pauseBox, pauseText);
    col1.append(enableLabel, pauseLabel);

    const col2 = item('div', '', 'adv-col');
    const conflictBox = item('div', '', 'adv-card');
    conflictBox.append(
      item('b', `${t('同步冲突')}：${view.conflicts == null ? '—' : view.conflicts}`),
      actionButton(t('查看冲突'), () => {
        modal.close();
        actions.conflicts();
      }),
    );
    const scanBox = item('div', '', 'adv-card');
    const scanBtn = actionButton(t('重新扫描'), () => actions.manage({ action: 'rescan', libraryId: entry.id }));
    scanBtn.disabled = Boolean(!view.canRescan || globalPause || disabled || paused || view.badge.state === 'running');
    scanBox.append(item('b', t('立即扫描')), scanBtn);
    col2.append(conflictBox, scanBox);

    adv.replaceChildren(col1, col2);
  }

  return {
    open(ctx: LibraryModalContext, initialTab = 'general') {
      activeLibraryId = ctx.view.entry.id;
      activateTab(initialTab);
      render(ctx);
      if (!modal.open) modal.showModal();
    },
    refresh(
      registry: LibraryRegistry,
      state: SyncState,
      devices: DeviceOverview,
      shares: LibraryShare[],
      rows: LibraryView[],
    ) {
      if (!modal.open || !activeLibraryId) return;
      const view = rows.find(r => r.entry.id === activeLibraryId);
      if (!view) {
        modal.close();
        return;
      }
      render({ registry, state, devices, shares, view });
    },
    isOpen: () => modal.open && Boolean(lastContext),
  };
}
