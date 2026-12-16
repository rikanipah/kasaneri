/** 同步面板的对端设备分组、地址编辑、连通性测试与新增设备表单。 */
import { errorText } from '../../core/errors';
import { t } from '../../core/i18n';
import type { SyncPanelState } from './panel-state';

export function renderSyncPeers(
  peers: HTMLElement,
  state: SyncPanelState,
  apply: () => Promise<boolean>,
  isActive: () => boolean,
  rerender: () => void,
): void {
  type DeviceGroup = { name: string; peers: Array<{ name: string; address: string }> };
  const groups: DeviceGroup[] = [];
  for (const peer of state.draft.peers) {
    const name = peer.name || peer.address;
    const existing = groups.find(group => group.name === name);
    if (existing) existing.peers.push(peer);
    else groups.push({ name, peers: [peer] });
  }
  const commit = (next: Array<{ name: string; address: string }>) => {
    state.draft.peers = next;
    void apply().then(saved => {
      if (saved && isActive()) rerender();
    });
  };
  const rebuild = (target: DeviceGroup, name: string, addresses: string[]) => {
    const next: Array<{ name: string; address: string }> = [];
    for (const group of groups) {
      if (group === target) next.push(...addresses.map(address => ({ name, address })));
      else next.push(...group.peers);
    }
    return next;
  };
  function buildEditor(editorHost: HTMLElement, group: DeviceGroup): void {
    const gNameRow = document.createElement('label');
    gNameRow.className = 'setting-row';
    const gNameText = document.createElement('span');
    gNameText.textContent = t('设备名');
    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.value = group.name;
    nameInput.setAttribute('aria-label', t('设备名'));
    gNameRow.append(gNameText, nameInput);
    const list = document.createElement('div');
    list.className = 'sync-device-editor-list';
    const draft = group.peers.map(peer => peer.address);
    const renderList = () => {
      list.replaceChildren();
      draft.forEach((address, index) => {
        const row = document.createElement('div');
        row.className = 'sync-address-row';
        const input = document.createElement('input');
        input.type = 'text';
        input.value = address;
        input.setAttribute('aria-label', t('对端地址'));
        input.onchange = () => {
          draft[index] = input.value.trim();
        };
        const drop = document.createElement('button');
        drop.type = 'button';
        drop.textContent = t('删除');
        drop.onclick = () => {
          draft.splice(index, 1);
          renderList();
        };
        row.append(input, drop);
        list.append(row);
      });
    };
    renderList();
    const addRow = document.createElement('div');
    addRow.className = 'sync-peer-add';
    const addInput = document.createElement('input');
    addInput.placeholder = '192.168.1.8:38641';
    addInput.setAttribute('aria-label', t('对端地址'));
    const add = document.createElement('button');
    add.type = 'button';
    add.textContent = t('＋ 添加地址');
    add.onclick = () => {
      const value = addInput.value.trim();
      if (!value) return;
      draft.push(value);
      addInput.value = '';
      renderList();
    };
    addRow.append(addInput, add);
    const actions = document.createElement('div');
    actions.className = 'sync-device-editor-actions';
    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'primary';
    save.textContent = t('保存');
    save.onclick = () => {
      list.querySelectorAll('input').forEach((input, index) => {
        if (index < draft.length) draft[index] = input.value;
      });
      const addresses = draft.map(address => address.trim()).filter(Boolean);
      if (!addresses.length) return;
      commit(rebuild(group, nameInput.value.trim() || group.name, addresses));
    };
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = t('取消');
    cancel.onclick = () => {
      editorHost.hidden = true;
    };
    actions.append(save, cancel);
    editorHost.append(gNameRow, list, addRow, actions);
  }
  if (!groups.length) {
    const empty = document.createElement('p');
    empty.className = 'preference-hint';
    empty.textContent = t('输入另一台设备的地址和端口以添加对端。');
    peers.append(empty);
  }
  for (const group of groups) {
    const card = document.createElement('div');
    card.className = 'sync-device';
    const head = document.createElement('div');
    head.className = 'sync-device-head';
    const name = document.createElement('span');
    name.className = 'sync-device-name';
    name.textContent = group.name;
    const count = document.createElement('span');
    count.className = 'sync-device-count';
    count.textContent = t('{0} 个地址', String(group.peers.length));
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.textContent = t('编辑');
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = t('移除');
    remove.onclick = () => {
      remove.disabled = true;
      commit(state.draft.peers.filter(peer => (peer.name || peer.address) !== group.name));
    };
    head.append(name, count, edit, remove);

    const addresses = document.createElement('div');
    addresses.className = 'sync-device-addresses';
    for (const peer of group.peers) {
      const row = document.createElement('div');
      row.className = 'sync-address-row';
      const peerHost = document.createElement('span');
      peerHost.className = 'sync-peer-host';
      peerHost.textContent = peer.address;
      const test = document.createElement('button');
      test.type = 'button';
      test.textContent = t('测试连接');
      const result = document.createElement('span');
      result.className = 'sync-address-result';
      result.setAttribute('role', 'status');
      test.onclick = async () => {
        test.disabled = true;
        result.textContent = t('测试中…');
        try {
          result.textContent = (await window.reading.syncTestPeer(peer.address)).message;
        } catch (error) {
          result.textContent = errorText(error);
        } finally {
          test.disabled = false;
        }
      };
      row.append(peerHost, test, result);
      addresses.append(row);
    }

    const editor = document.createElement('div');
    editor.className = 'sync-device-editor';
    editor.hidden = true;
    edit.onclick = () => {
      editor.hidden = !editor.hidden;
      if (!editor.hidden && !editor.childElementCount) buildEditor(editor, group);
    };
    card.append(head, addresses, editor);
    peers.append(card);
  }

  const addDeviceButtonRow = document.createElement('div');
  addDeviceButtonRow.className = 'sync-peer-add';
  const newDeviceName = document.createElement('input');
  newDeviceName.placeholder = t('设备名（如：笔记本）');
  newDeviceName.setAttribute('aria-label', t('对端设备名'));
  const newDeviceAddress = document.createElement('input');
  newDeviceAddress.placeholder = '192.168.1.8:38641';
  newDeviceAddress.setAttribute('aria-label', t('对端地址'));
  const addDeviceButton = document.createElement('button');
  addDeviceButton.type = 'button';
  addDeviceButton.textContent = t('＋ 添加设备');
  const submitDevice = () => {
    const address = newDeviceAddress.value.trim();
    if (!address) {
      newDeviceAddress.focus();
      return;
    }
    const name = newDeviceName.value.trim() || address;
    commit([...state.draft.peers, { name, address }]);
  };
  addDeviceButton.onclick = submitDevice;
  newDeviceAddress.onkeydown = event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      submitDevice();
    }
  };
  addDeviceButtonRow.append(newDeviceName, newDeviceAddress, addDeviceButton);
  peers.append(addDeviceButtonRow);
}
