/** 同步管理窗口标签页弹窗：Syncthing 风格的编辑资料库（常规/共享/高级）与添加设备页签切换。 */
import { t } from '../../../core/i18n';
import type { DeviceOverview, LibraryRegistry, LibraryShare, SyncState } from '../../../core/model';
import { ShareDraft } from './sharing';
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

export function bindTabs(container: HTMLElement): (name: string) => void {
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
  let draft: ShareDraft;
  let saving = false;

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
  modal.oncancel = event => {
    if (saving) event.preventDefault();
  };
  const sharing = el('libModalShares');
  sharing.onchange = async () => {
    if (saving) return;
    sharing.inert = saving = true;
    el('libError').textContent = '';
    try {
      if (!(await actions.change(() => draft.save(window.syncOverview)))) el('libError').textContent = t('正在核对…');
    } catch (error) {
      el('libError').textContent = String(error);
    } finally {
      sharing.inert = saving = false;
      renderShares();
    }
  };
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
  modal.addEventListener('close', () => {
    activeLibraryId = null;
  });

  function render(ctx: LibraryModalContext) {
    el('libError').textContent = '';
    const { view } = ctx;
    const { entry, paused, globalPause, disabled } = view;
    el('libModalTitle').textContent = `${t('编辑资料库')} (${entry.displayName || entry.name})`;
    (el('libNameInput') as HTMLInputElement).value = entry.displayName || entry.name;
    (el('libIdInput') as HTMLInputElement).value = entry.sharedId;
    (el('libPathInput') as HTMLInputElement).value = entry.path ?? t('默认位置');

    context = ctx;
    renderShares();
    el('fullConfirm').hidden = true;
    el('fullBox').hidden = !view.current;
    const scanBox = el('scanBox');
    const scanBtn = actionButton(t('重新扫描'), () => actions.manage({ action: 'rescan', libraryId: entry.id }));
    scanBtn.disabled = Boolean(!view.canRescan || globalPause || disabled || paused || view.badge.state === 'running');
    scanBox.replaceChildren(item('b', t('资料库扫描')), scanBtn);
  }

  return {
    open(ctx: LibraryModalContext, initialTab = 'general') {
      activeLibraryId = ctx.view.entry.id;
      activateTab(initialTab);
      render(ctx);
      if (!modal.open) modal.showModal();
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
