/** 首次启动窗口与主进程之间的受限通信桥（内置精简双语文案，避免打包整张主界面词表）。 */
import { ipcRenderer } from 'electron';

const ONBOARDING_EN: Record<string, string> = {
  '显示名称（可选，支持中文）': 'Display name (optional)',
  '目录名称': 'Folder name',
  '设置资料库': 'Set Up Your Library',
  '资料库位置': 'Library location',
  '选择文件夹': 'Choose folder',
  '新建资料库': 'New library',
  '打开已有资料库': 'Open an existing library',
  '资料库名称': 'Library name',
  '支持中文、日文等多种语言，最多 64 个字符。请使用有效的 Windows 文件夹名。':
    'Use a valid Windows folder name in any language, up to 64 characters.',
  '选择存放新库的父文件夹': 'Choose the parent folder for the new library',
  '创建资料库': 'Create library',
  '新资料库设置': 'New library settings',
  '启用新资料库的桌面同步': 'Enable desktop sync for the new library',
  '打开已有库会沿用其设置。': 'An existing library keeps its settings.',
  '新库的对端可稍后在同步设置中添加。': 'You can add peers later in Sync settings.',
  '退出': 'Exit',
  '打开资料库': 'Open library',
};

function localizeOnboarding() {
  const isEn = new URLSearchParams(location.search).get('locale') === 'en';
  document.documentElement.lang = isEn ? 'en' : 'zh-CN';
  const tr = (text: string): string => (isEn && Object.hasOwn(ONBOARDING_EN, text) ? ONBOARDING_EN[text]! : text);
  if (!isEn) return tr;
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
  return tr;
}

window.addEventListener('DOMContentLoaded', () => {
  if (new URLSearchParams(location.search).has('manager')) {
    void import('./library-chooser.js').then(mod => mod.mountChooser());
    return;
  }
  const tr = localizeOnboarding();
  const label = document.querySelector<HTMLInputElement>('#library-label')!;
  const form = document.querySelector<HTMLFormElement>('form')!;
  const create = document.querySelector<HTMLInputElement>('#create')!;
  const open = document.querySelector<HTMLInputElement>('#open')!;
  const name = document.querySelector<HTMLInputElement>('#library-name')!;
  const path = document.querySelector<HTMLInputElement>('#library-path')!;
  const submit = document.querySelector<HTMLButtonElement>('button[type=submit]')!;
  const choose = document.querySelector<HTMLButtonElement>('#choose')!;
  const cancel = document.querySelector<HTMLButtonElement>('#cancel')!;
  const options = document.querySelector<HTMLFieldSetElement>('#options')!;
  const preview = document.querySelector<HTMLOutputElement>('#preview')!;
  const sync = document.querySelector<HTMLInputElement>('#sync')!;
  const error = document.querySelector<HTMLElement>('#error')!;
  const showError = (reason: unknown) => {
    const message = reason instanceof Error ? reason.message : String(reason);
    error.textContent = message.replace(/^Error invoking remote method .*?: Error: /u, '');
  };
  const paths = { create: '', open: '' };
  let busy = false;
  let nameEdited = false;
  let parentEdited = false;
  const mode = (): keyof typeof paths => (create.checked ? 'create' : 'open');
  const update = () => {
    const creating = create.checked;
    const dir = path.value.trim();
    const title = name.value.trim();
    document.querySelector<HTMLElement>('#name-fields')!.hidden = !creating;
    document.querySelector<HTMLElement>('#destination')!.hidden = !creating;
    document.querySelector<HTMLElement>('#existing-tip')!.hidden = creating;
    document.querySelector<HTMLElement>('#path-label')!.textContent = tr(
      creating ? '选择存放新库的父文件夹' : '资料库位置',
    );
    preview.textContent =
      creating && dir && title ? dir.replace(/[\\/]+$/u, '') + (dir.startsWith('/') ? '/' : '\\') + title : '';
    options.hidden = !creating;
    label.disabled = name.disabled = options.disabled = busy || !creating;
    create.disabled = open.disabled = path.disabled = choose.disabled = cancel.disabled = busy;
    submit.disabled = busy || !dir || (creating && !title);
    submit.textContent = tr(creating ? '创建资料库' : '打开资料库');
  };
  const edit = () => {
    error.textContent = '';
    paths[mode()] = path.value;
    update();
  };
  create.onchange = open.onchange = () => {
    path.value = paths[mode()];
    edit();
  };
  path.oninput = () => {
    if (create.checked) parentEdited = true;
    edit();
  };
  name.oninput = () => {
    nameEdited = true;
    edit();
  };
  update();
  void ipcRenderer
    .invoke('onboarding:defaults')
    .then(defaults => {
      if (!nameEdited) name.value = defaults.name;
      if (!parentEdited) paths.create = defaults.path;
      if (create.checked) path.value = paths.create;
      update();
    })
    .catch(showError);
  choose.onclick = async () => {
    if (busy) return;
    busy = true;
    update();
    try {
      const chosen = await ipcRenderer.invoke('onboarding:choose', mode());
      if (chosen) {
        if (create.checked) parentEdited = true;
        path.value = chosen;
        edit();
      }
    } catch (reason) {
      showError(reason);
    } finally {
      busy = false;
      update();
    }
  };
  const finish = async (exit: boolean) => {
    if (busy || (!exit && submit.disabled)) return;
    busy = true;
    update();
    error.textContent = '';
    try {
      if (exit) await ipcRenderer.invoke('onboarding:cancel');
      else {
        const input = { mode: mode(), path: path.value.trim() };
        await ipcRenderer.invoke(
          'onboarding:submit',
          create.checked
            ? {
                ...input,
                ...(label.value.trim() ? { displayName: label.value.trim() } : {}),
                name: name.value,
                backup: false,
                sync: sync.checked,
              }
            : input,
        );
      }
    } catch (reason) {
      showError(reason);
      busy = false;
      update();
    }
  };
  cancel.onclick = () => finish(true);
  form.onsubmit = event => {
    event.preventDefault();
    return finish(false);
  };
});
