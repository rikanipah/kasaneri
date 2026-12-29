/** 在同步管理窗口中编辑已保存的连接参数，轮询概览不能覆盖输入。 */
import { mountSyncWindow } from '../ui/preferences';
import { t } from '../core/i18n';
import { connectionTest, createConflictManager, renderSync, SyncPanelState } from '../features/sync';

let updateControls: ReturnType<typeof renderSync>;
mountSyncWindow({ connectionTest, createConflictManager }, state => updateControls?.(state));
async function openConfiguration() {
  const dialog = document.querySelector<HTMLDialogElement>('#configuration')!;
  if (dialog.open) return;
  const body = dialog.querySelector<HTMLElement>('.modal-body')!;
  const state = new SyncPanelState();
  const controls = window.syncControls!;
  const render = () => {
    body.replaceChildren();
    updateControls = renderSync(body, state, {
      hint(text) {
        const p = document.createElement('p');
        p.textContent = text;
        body.append(p);
      },
      section(name) {
        const group = document.createElement('section');
        const title = document.createElement('h3');
        title.textContent = name;
        group.append(title);
        body.append(group);
        return group;
      },
    });
  };
  const loading = document.createElement('p');
  loading.textContent = t('正在核对…');
  body.replaceChildren(loading);
  dialog.addEventListener(
    'close',
    () => {
      updateControls = undefined;
    },
    { once: true },
  );
  dialog.showModal();
  try {
    const snapshot = await controls.syncStatus();
    if (!dialog.open || !loading.isConnected) return;
    state.applyStatus(snapshot);
    render();
  } catch (error) {
    if (loading.isConnected) loading.textContent = String(error);
    else throw error;
  }
}

document.getElementById('settings')!.onclick = () =>
  void openConfiguration().catch(error => {
    document.getElementById('error')!.textContent = String(error);
  });
