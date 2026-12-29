/** 同步管理窗口标签页弹窗：编辑资料库（常规/共享/高级）与添加设备页签切换。 */
import { t } from '../../../core/i18n';
import type { DeviceOverview, LibraryRegistry, LibraryShare, SyncState } from '../../../core/model';
import { ShareDraft } from './sharing';
import { bindForceModal } from './force-modal';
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
  change: (run: () => Promise<unknown>) => Promise<boolean>;
}

export function bindTabs(container: HTMLElement, onActivate?: (name: string) => void): (name: string) => void {
  const buttons = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  const panels = [...container.querySelectorAll<HTMLElement>('[role="tabpanel"]')];
  const activate = (name: string) => {
    for (const btn of buttons) {
      const active = btn.dataset.tab === name;
      btn.setAttribute('aria-selected', String(active));
      btn.tabIndex = active ? 0 : -1;
    }
    container.querySelector('.modal-body')?.scrollTo(0, 0);
    for (const panel of panels) {
      panel.hidden = panel.dataset.panel !== name;
    }
    onActivate?.(name);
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
  let activeLibraryId: string | null = null;
  let currentSharedId: string | null = null;
  // 切到「强制同步」页签时通知内容填充方（detail 为当前库 sharedId）。
  const activateTab = bindTabs(modal, name => {
    if (name === 'force') document.dispatchEvent(new CustomEvent('force-tab', { detail: currentSharedId }));
  });
  let draft: ShareDraft;
  let saving = false;

  el('libTabGeneral').textContent = t('常规');
  el('libTabSharing').textContent = t('共享');
  el('libTabAdvanced').textContent = t('高级');
  el('libTabForce').textContent = t('强制同步');
  el('forceHistoryTitle').textContent = t('强制同步历史');
  el('libNameLabel').textContent = t('资料库名称');
  el('libNameHint').textContent = t('在此重命名将同步本地库');
  const nameInput = el('libNameInput') as HTMLInputElement;
  let savedName = '';
  el('libGroupLabel').textContent = t('资料库组');
  el('libGroupHint').textContent = t('资料库的可选分组。各设备可设置不同分组。');
  const groupInput = el('libGroupInput') as HTMLInputElement;
  const groupList = el('libGroupList') as HTMLDataListElement;
  groupInput.placeholder = t('留空则不分组，可直接输入新组名或选择已有分组');
  const fillGroupSuggestions = (registry?: LibraryRegistry) => {
    const names = [
      ...new Set((registry?.libraries ?? []).map(item => (item.syncGroup ?? '').trim()).filter(Boolean)),
    ].sort((a, b) => a.localeCompare(b));
    groupList.replaceChildren(
      ...names.map(name => {
        const opt = document.createElement('option');
        opt.value = name;
        return opt;
      }),
    );
  };
  let savedGroup = '';
  let savedPath = '';
  el('libIdLabel').textContent = t('资料库标识');
  el('libIdHint').textContent = t('资料库标识是对照同一资料库同步的唯一标识，与命名无关。');
  el('libPathLabel').textContent = t('资料库路径');
  el('libPathHint').textContent = t('若资料库已有数据，更改资料库路径也会迁移原路径数据。');
  el('libCopyId').textContent = t('复制标识');
  el('libBrowsePath').textContent = t('选择目录…');
  const libSaveBtn = el('libSave') as HTMLButtonElement;
  const libCancelBtn = el('libCancel') as HTMLButtonElement;
  libSaveBtn.textContent = t('保存');
  libCancelBtn.textContent = t('取消');
  const libRemove = el('libRemove') as HTMLButtonElement;
  const libRemoveCancel = el('libRemoveCancel') as HTMLButtonElement;
  const libRemoveAccept = el('libRemoveAccept') as HTMLButtonElement;
  libRemove.textContent = t('移出同步');
  libRemoveCancel.textContent = t('取消');
  libRemoveAccept.textContent = t('确定');
  const resetLibRemove = () => {
    libRemove.hidden = false;
    libRemoveCancel.hidden = libRemoveAccept.hidden = true;
  };
  libRemove.onclick = () => {
    libRemove.hidden = true;
    libRemoveCancel.hidden = libRemoveAccept.hidden = false;
  };
  libRemoveCancel.onclick = resetLibRemove;
  libRemoveAccept.onclick = async () => {
    if (saving || !context) return;
    saving = true;
    el('libError').textContent = '';
    try {
      const ok = await actions.change(() => window.syncOverview.setEnabled(context.view.entry.id, false));
      if (ok) modal.close();
    } catch (error) {
      el('libError').textContent = String(error).split('Error: ').pop() || String(error);
    } finally {
      saving = false;
      resetLibRemove();
    }
  };
  const pathInput = el('libPathInput') as HTMLInputElement;
  const browsePathBtn = el('libBrowsePath') as HTMLButtonElement;
  const saveAll = async () => {
    if (saving || !context) return;
    const nextName = nameInput.value.trim();
    if (!nextName) {
      el('libError').textContent = t('资料库名称不能为空。');
      return;
    }
    const nextGroup = groupInput.value.trim();
    const nextPath = pathInput.value.trim();
    const { entry } = context.view;
    const nameChanged = nextName !== savedName;
    const groupChanged = nextGroup !== savedGroup;
    const pathChanged = Boolean(nextPath && nextPath !== savedPath && nextPath !== t('默认位置'));
    saving = true;
    libSaveBtn.disabled = libCancelBtn.disabled = browsePathBtn.disabled = true;
    el('libError').textContent = '';
    try {
      const ok = await actions.change(async () => {
        if (nameChanged) await window.syncOverview.renameLibrary(entry.id, nextName);
        if (groupChanged) await window.syncOverview.setGroup(entry.id, nextGroup);
        if (pathChanged) await window.syncOverview.moveLibraryPath(entry.id, entry.sharedId, nextPath);
        await draft.save(window.syncOverview);
      });
      if (ok) {
        savedName = nextName;
        savedGroup = nextGroup;
        if (pathChanged) savedPath = nextPath;
        modal.close();
      } else {
        el('libError').textContent = t('正在核对…');
      }
    } catch (error) {
      el('libError').textContent = String(error).split('Error: ').pop() || String(error);
    } finally {
      saving = false;
      libSaveBtn.disabled = libCancelBtn.disabled = browsePathBtn.disabled = false;
    }
  };
  libSaveBtn.onclick = () => void saveAll();
  libCancelBtn.onclick = () => {
    if (!saving) modal.close();
  };
  for (const input of [nameInput, groupInput, pathInput]) {
    input.onkeydown = event => {
      if (event.key === 'Enter') {
        event.preventDefault();
        void saveAll();
      }
    };
  }
  browsePathBtn.onclick = async () => {
    if (saving) return;
    el('libError').textContent = '';
    try {
      const picked = await window.syncOverview.pickDirectory(pathInput.value.trim() || undefined);
      if (picked) pathInput.value = picked;
    } catch (error) {
      el('libError').textContent = String(error).split('Error: ').pop() || String(error);
    }
  };
  modal.oncancel = event => {
    if (saving) event.preventDefault();
  };
  const sharing = el('libModalShares');
  let context: LibraryModalContext;
  function renderShares() {
    const { view, devices, shares } = context;
    draft = new ShareDraft(shares);
    const choices = devices.paired.map(d => draft.option(view.entry, d, false));
    sharing.replaceChildren(
      ...(choices.length ? choices : [item('p', t('暂无已配对设备。请在“设备”中添加设备后再共享。'), 'muted')]),
    );
  }
  el('libCopyId').onclick = async () => {
    const value = (el('libIdInput') as HTMLInputElement).value;
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      el('libCopyId').textContent = t('已复制');
    } catch {
      el('libCopyId').textContent = t('复制失败');
    }
    window.setTimeout(() => {
      el('libCopyId').textContent = t('复制标识');
    }, 1500);
  };
  bindForceModal(
    modal,
    () => (context ? { sharedId: context.view.entry.sharedId } : undefined),
    () => saving,
  );
  modal.addEventListener('close', () => {
    activeLibraryId = null;
    currentSharedId = null;
  });

  function render(ctx: LibraryModalContext) {
    el('libError').textContent = '';
    const { view } = ctx;
    currentSharedId = view.entry.sharedId;
    const { entry, paused, globalPause, disabled } = view;
    const displayName = entry.displayName || entry.name;
    el('libModalTitle').textContent = displayName;
    savedName = displayName;
    nameInput.value = displayName;
    savedGroup = (entry.syncGroup ?? '').trim();
    groupInput.value = savedGroup;
    fillGroupSuggestions(ctx.registry);
    (el('libIdInput') as HTMLInputElement).value = entry.sharedId;
    savedPath = entry.path ?? t('默认位置');
    pathInput.value = savedPath;
    resetLibRemove();

    context = ctx;
    renderShares();
    el('fullConfirm').hidden = true;
    el('fullBox').hidden = !view.current;
    el('forceBox').hidden = !view.current;
    const scanBox = el('scanBox');
    const scanBtn = actionButton(t('重新扫描'), () => actions.manage({ action: 'rescan', libraryId: entry.id }));
    scanBtn.disabled = Boolean(!view.canRescan || globalPause || disabled || paused || view.badge.state === 'running');
    scanBox.replaceChildren(item('b', t('资料库扫描')), scanBtn);
  }

  return {
    open(ctx: LibraryModalContext, initialTab = 'general') {
      activeLibraryId = ctx.view.entry.id;
      currentSharedId = ctx.view.entry.sharedId;
      render(ctx);
      if (!modal.open) {
        modal.showModal();
        (document.activeElement as HTMLElement | null)?.blur?.();
      }
      activateTab(initialTab);
    },
    refresh(rows: LibraryView[], devices: DeviceOverview, shares: LibraryShare[]) {
      if (!modal.open) return;
      const view = rows.find(
        row => row.entry.id === activeLibraryId && row.entry.sharedId === context.view.entry.sharedId,
      );
      if (!view || view.current !== context.view.current) return modal.close();
      const changed =
        JSON.stringify([context.shares, context.devices.paired, context.view.disabled]) !==
        JSON.stringify([shares, devices.paired, view.disabled]);
      context = { ...context, view, devices, shares };
      if (!saving && changed) renderShares();
      const scan = el('scanBox').querySelector('button')!;
      scan.disabled =
        !view.canRescan || view.globalPause || view.disabled || view.paused || view.badge.state === 'running';
    },
  };
}

export function createAddLibraryModal(change: (run: () => Promise<unknown>) => Promise<boolean>) {
  const modal = document.querySelector<HTMLDialogElement>('#addLibraryModal')!;
  const select = el('addLibSelect') as HTMLSelectElement;
  const pickBtn = el('addLibPickExisting') as HTMLButtonElement;
  const addGroupInput = el('addLibGroupInput') as HTMLInputElement;
  const groupList = el('libGroupList') as HTMLDataListElement;
  const pathInput = el('addLibPathInput') as HTMLInputElement;
  const browseBtn = el('addLibBrowse') as HTMLButtonElement;
  const submitBtn = el('addLibSubmit') as HTMLButtonElement;
  let busy = false;
  let byId = new Map<string, LibraryRegistry['libraries'][number]>();

  el('addLibTitle').textContent = t('添加资料库');
  el('addLibExistingLabel').textContent = t('已录入的资料库');
  el('addLibExistingHint').textContent = t('从已录入 Kasaneri 的资料库中选择，选中后点击添加即可加入同步。');
  pickBtn.textContent = t('添加');
  el('addLibGroupLabel').textContent = t('资料库组');
  el('addLibGroupHint').textContent = t('资料库的可选分组。各设备可设置不同分组。');
  addGroupInput.placeholder = t('留空则不分组，可直接输入新组名或选择已有分组');
  el('addLibPathLabel').textContent = t('资料库路径');
  el('addLibPathHint').textContent = t('可直接输入已有 Kasaneri 资料库目录路径，或点击右侧在系统文件管理器中选择。');
  pathInput.placeholder = t('输入或选择资料库目录路径');
  browseBtn.textContent = t('选择目录…');
  submitBtn.textContent = t('添加');

  select.onchange = () => {
    const chosen = byId.get(select.value);
    if (chosen?.path) pathInput.value = chosen.path;
    pickBtn.disabled = !chosen || chosen.syncEnabled !== false;
  };
  pickBtn.onclick = async () => {
    if (busy) return;
    const chosen = byId.get(select.value);
    if (!chosen || chosen.syncEnabled !== false) {
      el('addLibError').textContent = t('请先选择一个未加入同步的资料库。');
      return;
    }
    busy = true;
    pickBtn.disabled = browseBtn.disabled = submitBtn.disabled = true;
    el('addLibError').textContent = '';
    try {
      const group = addGroupInput.value.trim();
      const ok = await change(async () => {
        if (group) await window.syncOverview.setGroup(chosen.id, group);
        await window.syncOverview.setEnabled(chosen.id, true);
      });
      if (ok) modal.close();
    } catch (error) {
      el('addLibError').textContent = String(error).split('Error: ').pop() || String(error);
    } finally {
      busy = false;
      browseBtn.disabled = submitBtn.disabled = false;
      pickBtn.disabled = !byId.get(select.value);
    }
  };

  const submitPath = async () => {
    if (busy) return;
    const raw = pathInput.value.trim();
    if (!raw) {
      el('addLibError').textContent = t('请输入或选择资料库目录路径。');
      return;
    }
    busy = true;
    pickBtn.disabled = browseBtn.disabled = submitBtn.disabled = true;
    el('addLibError').textContent = '';
    try {
      const group = addGroupInput.value.trim();
      const ok = await change(async () => {
        const added = await window.syncOverview.addLibraryPath(raw);
        if (group && added?.id) await window.syncOverview.setGroup(added.id, group);
      });
      if (ok) modal.close();
    } catch (error) {
      el('addLibError').textContent = String(error).split('Error: ').pop() || String(error);
    } finally {
      busy = false;
      browseBtn.disabled = submitBtn.disabled = false;
      pickBtn.disabled = !byId.get(select.value);
    }
  };
  browseBtn.onclick = async () => {
    if (busy) return;
    el('addLibError').textContent = '';
    try {
      const picked = await window.syncOverview.pickDirectory(pathInput.value.trim() || undefined);
      if (picked) pathInput.value = picked;
    } catch (error) {
      el('addLibError').textContent = String(error).split('Error: ').pop() || String(error);
    }
  };
  submitBtn.onclick = () => void submitPath();
  pathInput.onkeydown = event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      void submitPath();
    }
  };

  return {
    open(registry?: LibraryRegistry) {
      el('addLibError').textContent = '';
      pathInput.value = '';
      addGroupInput.value = '';
      const all = registry?.libraries ?? [];
      const groupNames = [...new Set(all.map(entry => (entry.syncGroup ?? '').trim()).filter(Boolean))].sort((a, b) =>
        a.localeCompare(b),
      );
      groupList.replaceChildren(
        ...groupNames.map(name => {
          const opt = document.createElement('option');
          opt.value = name;
          return opt;
        }),
      );
      byId = new Map(all.map(entry => [entry.id, entry]));
      const placeholder = document.createElement('option');
      placeholder.value = '';
      placeholder.textContent = t('请选择已录入的资料库…');
      const options = all.map(entry => {
        const opt = document.createElement('option');
        opt.value = entry.id;
        const name = entry.displayName || entry.name;
        const loc = entry.path ?? t('默认位置');
        const already = entry.syncEnabled !== false;
        opt.textContent = already ? `${name}（${t('已在同步中')}） — ${loc}` : `${name} — ${loc}`;
        opt.disabled = already;
        return opt;
      });
      select.replaceChildren(placeholder, ...options);
      const firstAvailable = all.find(entry => entry.syncEnabled === false);
      select.value = firstAvailable ? firstAvailable.id : '';
      if (firstAvailable?.path) pathInput.value = firstAvailable.path;
      pickBtn.disabled = !firstAvailable;
      if (!modal.open) {
        modal.showModal();
        (document.activeElement as HTMLElement | null)?.blur?.();
      }
    },
  };
}
