/** 首次启动窗口与主进程之间的受限通信桥（内置精简双语文案，避免打包整张主界面词表）。 */
import { ipcRenderer } from 'electron';

const ONBOARDING_EN: Record<string, string> = {
  '设置资料库': 'Set Up Your Library',
  '资料库位置': 'Library location',
  '选择文件夹': 'Choose folder',
  '可以新建资料库，也可以打开已有的 Kasaneri 资料库。': 'Create a new library or open an existing Kasaneri library.',
  '新资料库设置': 'New library settings',
  '自动备份新资料库': 'Automatically back up the new library',
  '启用新资料库的桌面同步': 'Enable desktop sync for the new library',
  '打开已有库会沿用其设置。新库的对端可稍后在同步设置中添加。':
    'An existing library keeps its settings. You can add peers for a new library later in Sync settings.',
  '退出': 'Exit',
  '打开资料库': 'Open library',
};

function localizeOnboarding(): void {
  const isEn = new URLSearchParams(location.search).get('locale') === 'en';
  document.documentElement.lang = isEn ? 'en' : 'zh-CN';
  if (!isEn) return;
  const tr = (text: string): string => (Object.hasOwn(ONBOARDING_EN, text) ? ONBOARDING_EN[text]! : text);
  for (const element of document.querySelectorAll('[data-i18n]')) {
    element.textContent = tr(element.textContent ?? '');
  }
  for (const element of document.querySelectorAll('[data-i18n-attrs]')) {
    const names = element.getAttribute('data-i18n-attrs')?.split(' ') ?? [];
    for (const name of names) {
      const value = element.getAttribute(name);
      if (value !== null) element.setAttribute(name, tr(value));
    }
  }
}

window.addEventListener('DOMContentLoaded', () => {
  localizeOnboarding();
  const form = document.querySelector<HTMLFormElement>('form')!;
  const path = document.querySelector<HTMLInputElement>('#library-path')!;
  const backup = document.querySelector<HTMLInputElement>('#backup')!;
  const sync = document.querySelector<HTMLInputElement>('#sync')!;
  const error = document.querySelector<HTMLElement>('#error')!;
  const showError = (reason: unknown) => {
    const message = reason instanceof Error ? reason.message : String(reason);
    error.textContent = message.replace(/^Error invoking remote method .*?: Error: /u, '');
  };
  void ipcRenderer
    .invoke('onboarding:default')
    .then(value => {
      if (!path.value) path.value = value;
    })
    .catch(showError);
  document.querySelector<HTMLButtonElement>('#choose')!.onclick = async () => {
    try {
      const chosen = await ipcRenderer.invoke('onboarding:choose');
      if (chosen) path.value = chosen;
    } catch (reason) {
      showError(reason);
    }
  };
  document.querySelector<HTMLButtonElement>('#cancel')!.onclick = () =>
    void ipcRenderer.invoke('onboarding:cancel').catch(showError);
  form.onsubmit = async event => {
    event.preventDefault();
    const submit = document.querySelector<HTMLButtonElement>('button[type=submit]')!;
    submit.disabled = true;
    error.textContent = '';
    try {
      await ipcRenderer.invoke('onboarding:submit', { path: path.value, backup: backup.checked, sync: sync.checked });
    } catch (reason) {
      showError(reason);
      submit.disabled = false;
    }
  };
});
