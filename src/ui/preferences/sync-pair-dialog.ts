/** 同步管理窗口的设备配对弹窗、地址编辑、局域网发现与设备请求列表。 */
import { t } from '../../core/i18n';
import type { DeviceCommand, DeviceContact, DeviceOverview, LibraryRegistry, LibraryShare } from '../../core/model';
import { actionButton, bindTabs, el, item } from './sync-overview';
import { ShareDraft } from './sync-overview/sharing';

export interface PairDialogHost {
  getBusy: () => boolean;
  setBusy: (value: boolean) => void;
  getState: () => { registry?: LibraryRegistry; shares: LibraryShare[]; devices: DeviceOverview };
  setShares: (shares: LibraryShare[]) => void;
  change: (work: () => Promise<unknown>) => Promise<boolean>;
  sendDevice: (command: DeviceCommand) => Promise<boolean>;
}

export function createPairDialogController(host: PairDialogHost) {
  const dialog = document.querySelector<HTMLDialogElement>('#pair')!;
  const activatePairTab = bindTabs(dialog);
  const form = document.querySelector<HTMLFormElement>('#deviceForm')!;
  const field = (key: string) => document.querySelector<HTMLInputElement>('#' + key)!;
  form.addEventListener(
    'invalid',
    event => {
      if (event.target === form.querySelector(':invalid'))
        activatePairTab(event.target === field('addressInput') ? 'advanced' : 'general');
    },
    true,
  );

  let discoverPhase: 'idle' | 'scanning' | 'empty' = 'idle';
  let discoverTimer: number | undefined;
  const clearDiscoverTimer = () => {
    if (discoverTimer !== undefined) {
      window.clearTimeout(discoverTimer);
      discoverTimer = undefined;
    }
  };

  let addressItems: string[] = [];
  let onAddressChanged: (() => void) | undefined;
  const renderAddressList = () => {
    const listHost = el('addressList');
    if (!addressItems.length) {
      listHost.replaceChildren(item('p', t('暂无地址，请在上方添加。'), 'address-empty'));
      return;
    }
    listHost.replaceChildren(
      ...addressItems.map((addr, index) => {
        const row = item('div', '', 'address-item');
        const text = item('span', addr);
        text.title = addr;
        const remove = actionButton(t('删除'), () => {
          addressItems = addressItems.filter((_, i) => i !== index);
          renderAddressList();
          onAddressChanged?.();
        });
        remove.type = 'button';
        row.append(text, remove);
        return row;
      }),
    );
  };

  const appendAddressInput = (triggerChange = true) => {
    const raw = field('addressInput').value.trim();
    if (!raw) return false;
    const parts = raw.split(/[\s,，]+/).filter(Boolean);
    let added = false;
    for (const part of parts) {
      if (!addressItems.includes(part)) {
        addressItems = [...addressItems, part];
        added = true;
      }
    }
    field('addressInput').value = '';
    if (added) {
      renderAddressList();
      if (triggerChange) onAddressChanged?.();
    }
    return added;
  };

  el('addressAdd').textContent = t('添加');
  el('addressAdd').onclick = () => {
    appendAddressInput(true);
  };
  field('addressInput').placeholder = t('输入 IP 或主机名，端口可选');
  field('addressInput').onkeydown = event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      appendAddressInput(true);
    }
  };

  function renderDiscovery() {
    const lanBox = el('pairLanList');
    const found = host.getState().devices.discovered;
    const currentId = field('peerId').value.trim().toLowerCase();
    if (!found.length) {
      const emptyText =
        discoverPhase === 'scanning'
          ? t('发现中……')
          : discoverPhase === 'empty'
            ? t('暂无已发现的局域网设备。')
            : t('请点击发现设备以发现设备');
      lanBox.replaceChildren(item('p', emptyText, 'lan-empty'));
    } else {
      clearDiscoverTimer();
      discoverPhase = 'idle';
      lanBox.replaceChildren(
        ...found.map(d => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'lan-device-item' + (currentId === d.deviceId.toLowerCase() ? ' is-selected' : '');
          const idLine = item('span', d.deviceId, 'lan-device-sub');
          idLine.title = d.deviceId;
          const addrText = d.addresses.join(' · ');
          const addrLine = item('span', addrText, 'lan-device-sub');
          addrLine.title = addrText;
          btn.append(item('b', d.name), idLine, addrLine);
          btn.onclick = () => {
            field('peerName').value = d.name;
            field('peerId').value = d.deviceId;
            addressItems = [...d.addresses];
            field('addressInput').value = '';
            renderAddressList();
            activatePairTab('general');
            renderDiscovery();
          };
          return btn;
        }),
      );
    }
  }

  function renderPairExtras(action: 'add' | 'edit' | 'remove', draft: ShareDraft, device?: DeviceContact) {
    const shareBox = el('pairShareList');
    const { registry, devices } = host.getState();
    if (action !== 'edit' || !device || !registry) {
      shareBox.replaceChildren(item('p', t('设备配对完成后可在此直接勾选要共享的资料库。'), 'muted'));
    } else {
      const paired = devices.paired.find(d => d.deviceId === device.deviceId);
      shareBox.replaceChildren(...(paired ? registry.libraries.map(lib => draft.option(lib, paired, true)) : []));
    }
    el('discovery').hidden = action !== 'add';
    renderDiscovery();
  }

  function promptDevice(action: 'add' | 'edit', device?: DeviceContact) {
    if (host.getBusy()) return;
    const adding = action === 'add';
    const editing = action === 'edit';
    const title = editing ? t('编辑') : t('添加设备');
    form.reset();
    activatePairTab('general');
    el('pairTabs').hidden = false;
    el('formTitle').textContent = title;
    el('fields').hidden = false;
    form.noValidate = true;
    field('peerId').readOnly = editing;
    field('peerId').value = device?.deviceId ?? '';
    field('peerName').value = device?.name ?? '';
    addressItems = [...(device?.addresses ?? [])];
    field('addressInput').value = '';
    onAddressChanged = undefined;
    renderAddressList();
    el('prompt').textContent = t('配对只登记设备，不会自动共享资料库。');
    el('formError').textContent = '';
    let draft = new ShareDraft(host.getState().shares);
    clearDiscoverTimer();
    discoverPhase = 'idle';
    renderPairExtras(action, draft, device);
    form.querySelector('nav')!.hidden = !adding;
    const danger = el('pairDanger');
    const removeBtn = el('pairRemove') as HTMLButtonElement;
    const removeCancel = el('pairRemoveCancel') as HTMLButtonElement;
    const removeAccept = el('pairRemoveAccept') as HTMLButtonElement;
    danger.hidden = !editing;
    removeBtn.textContent = t('移除');
    removeCancel.textContent = t('取消');
    removeAccept.textContent = t('确定');
    const resetRemove = () => {
      removeBtn.hidden = false;
      removeCancel.hidden = removeAccept.hidden = true;
    };
    resetRemove();
    removeBtn.onclick = () => {
      removeBtn.hidden = true;
      removeCancel.hidden = removeAccept.hidden = false;
    };
    removeCancel.onclick = resetRemove;

    let prior = JSON.stringify(device && [device.deviceId, device.name, device.addresses]);
    const saveChanges = async (mode: 'add' | 'edit' | 'remove') => {
      if (host.getBusy()) return;
      if (mode !== 'remove') appendAddressInput(false);
      const data = {
        deviceId: field('peerId').value.trim().toLowerCase(),
        name: field('peerName').value.trim(),
        addresses: [...addressItems],
      };
      if (mode !== 'remove') {
        if (!data.name) {
          el('formError').textContent = t('请填写设备名。');
          activatePairTab('general');
          field('peerName').focus();
          return;
        }
        if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(data.deviceId)) {
          el('formError').textContent = t('请输入有效的设备标识，不能使用本机标识。');
          activatePairTab('general');
          field('peerId').focus();
          return;
        }
        if (!data.addresses.length) {
          el('formError').textContent = t('请至少添加一个设备地址。');
          activatePairTab('advanced');
          field('addressInput').focus();
          return;
        }
      }
      const values = JSON.stringify([data.deviceId, data.name, data.addresses]);
      host.setBusy(true);
      form.inert = true;
      el('formError').textContent = '';
      try {
        const update = async () => {
          if (mode === 'edit' && values === prior) return;
          await window.syncOverview.devices(
            mode === 'remove' ? { action: 'remove', deviceId: data.deviceId } : { action: mode, device: data },
          );
          prior = values;
        };
        if (await host.change(() => draft.save(window.syncOverview, update))) {
          if (mode !== 'edit') dialog.close();
          else {
            const nextShares = await window.syncOverview.shares({ action: 'list' });
            host.setShares(nextShares);
            draft = new ShareDraft(nextShares);
            renderPairExtras('edit', draft, device);
          }
        } else el('formError').textContent = t('正在核对…');
      } catch (error) {
        el('formError').textContent = String(error).split('Error: ').pop() || String(error);
        if (mode === 'edit') {
          draft = new ShareDraft(host.getState().shares);
          renderPairExtras('edit', draft, device);
        }
      } finally {
        form.inert = false;
        host.setBusy(false);
      }
    };
    el('pairShareList').onchange = () => {
      if (editing) void saveChanges('edit');
    };
    field('peerName').onchange = () => {
      if (editing) void saveChanges('edit');
    };
    onAddressChanged = () => {
      if (editing) void saveChanges('edit');
    };
    removeAccept.onclick = () => void saveChanges('remove');
    form.onsubmit = event => {
      event.preventDefault();
      void saveChanges(action);
    };
    dialog.showModal();
    if (adding) startDiscover();
  }

  const startDiscover = () => {
    clearDiscoverTimer();
    discoverPhase = 'scanning';
    renderDiscovery();
    discoverTimer = window.setTimeout(() => {
      discoverTimer = undefined;
      if (discoverPhase === 'scanning' && !host.getState().devices.discovered.length) {
        discoverPhase = 'empty';
        renderDiscovery();
      }
    }, 10000);
    void host.sendDevice({ action: 'discover' });
  };

  el('add').textContent = t('添加设备');
  el('add').onclick = () => promptDevice('add');
  el('discoveryTitle').textContent = t('附近的局域网设备');
  el('discover').textContent = t('发现设备');
  el('discover').onclick = startDiscover;
  el('nameLabel').textContent = t('设备名');
  el('idLabel').textContent = t('设备标识');
  el('addressLabel').textContent = t('设备地址');
  el('accept').textContent = t('确认');
  el('cancel').textContent = t('取消');
  el('cancel').onclick = () => {
    if (!host.getBusy()) dialog.close();
  };
  dialog.oncancel = event => {
    if (host.getBusy()) event.preventDefault();
  };

  return {
    dialog,
    promptDevice,
    refreshDiscovery: () => {
      if (dialog.open && !el('discovery').hidden) renderDiscovery();
    },
  };
}
