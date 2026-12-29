/** 首次启动窗口与主进程之间的受限通信桥（内置精简双语文案，避免打包整张主界面词表）。 */
import './window-theme';
import { ipcRenderer } from 'electron';

const ONBOARDING_EN: Record<string, string> = {
  '设置资料库': 'Set Up Your Library',
  '资料库位置': 'Library location',
  '选择文件夹': 'Choose folder',
  '重新选择': 'Choose another folder',
  '新建子目录': 'Create subfolder',
  '此目录已有资料库': 'This folder already contains a library.',
  '此目录非空，请选择空目录或新建子目录': 'This folder is not empty. Choose an empty folder or create a subfolder.',
  '新建资料库': 'New library',
  '打开已有资料库': 'Open an existing library',
  '资料库名称': 'Library name',
  '资料库路径': 'Library path',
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
  const params = new URLSearchParams(location.search);
  const accent = params.get('accent');
  if (accent && CSS.supports('color', accent)) document.documentElement.style.setProperty('--accent', accent);
  if (params.has('manager')) {
    void import('./library-chooser.js').then(mod => mod.mountChooser());
    return;
  }
  const tr = localizeOnboarding();
  const form = document.querySelector<HTMLFormElement>('form')!;
  const create = document.querySelector<HTMLInputElement>('#create')!;
  const open = document.querySelector<HTMLInputElement>('#open')!;
  const name = document.querySelector<HTMLInputElement>('#library-name')!;
  const path = document.querySelector<HTMLInputElement>('#library-path')!;
  const submit = document.querySelector<HTMLButtonElement>('button[type=submit]')!;
  const choose = document.querySelector<HTMLButtonElement>('#choose')!;
  const existing = document.querySelector<HTMLButtonElement>('#open-existing')!;
  const child = document.querySelector<HTMLButtonElement>('#new-child')!;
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
  let blocked: 'existing' | 'occupied' | undefined;
  let busy = false;
  let nameEdited = false;
  let pathEdited = false;
  const mode = (): keyof typeof paths => (create.checked ? 'create' : 'open');
  const update = () => {
    const creating = create.checked;
    const dir = path.value.trim();
    const title = name.value.trim();
    document.querySelector<HTMLElement>('#name-fields')!.hidden = !creating;
    document.querySelector<HTMLElement>('#destination')!.hidden = !creating;
    document.querySelector<HTMLElement>('#existing-tip')!.hidden = creating;
    document.querySelector<HTMLElement>('#path-label')!.textContent = tr(creating ? '资料库路径' : '资料库位置');
    preview.textContent = creating ? dir : '';
    options.hidden = !creating;
    name.disabled = options.disabled = busy || !creating;
    create.disabled = open.disabled = path.disabled = choose.disabled = cancel.disabled = busy;
    choose.textContent = tr(blocked ? '重新选择' : '选择文件夹');
    existing.hidden = blocked !== 'existing';
    child.hidden = blocked !== 'occupied';
    child.disabled = existing.disabled = busy;
    if (blocked)
      error.textContent = tr(blocked === 'existing' ? '此目录已有资料库' : '此目录非空，请选择空目录或新建子目录');
    submit.disabled = busy || !dir || (creating && (!title || !!blocked));
    submit.textContent = tr(creating ? '创建资料库' : '打开资料库');
  };
  const edit = () => {
    blocked = undefined;
    error.textContent = '';
    paths[mode()] = path.value;
    update();
  };
  create.onchange = open.onchange = () => {
    path.value = paths[mode()];
    edit();
  };
  path.oninput = () => {
    if (create.checked) pathEdited = true;
    edit();
  };
  name.oninput = () => {
    nameEdited = true;
    error.textContent = '';
    update();
  };
  update();
  void ipcRenderer
    .invoke('onboarding:defaults')
    .then(defaults => {
      if (!nameEdited) name.value = defaults.name;
      if (!pathEdited) paths.create = defaults.path;
      if (create.checked) path.value = paths.create;
      update();
    })
    .catch(showError);
  const selectPath = async (subfolder: boolean) => {
    if (busy) return;
    busy = true;
    update();
    try {
      const chosen = subfolder
        ? await ipcRenderer.invoke('onboarding:child', { path: path.value.trim(), name: name.value })
        : await ipcRenderer.invoke('onboarding:choose', mode());
      if (chosen) {
        if (create.checked) pathEdited = true;
        path.value = chosen;
        edit();
        if (create.checked) {
          const status = await ipcRenderer.invoke('onboarding:inspect', chosen);
          if (status === 'existing' || status === 'occupied') blocked = status;
        }
      }
    } catch (reason) {
      blocked = undefined;
      showError(reason);
    } finally {
      busy = false;
      update();
    }
  };
  choose.onclick = () => selectPath(false);
  child.onclick = () => selectPath(true);
  const finish = async (exit: boolean, openExisting = false) => {
    if (busy || (!exit && !openExisting && submit.disabled)) return;
    busy = true;
    update();
    error.textContent = '';
    try {
      if (exit) await ipcRenderer.invoke('onboarding:cancel');
      else {
        const input = { mode: mode(), path: path.value.trim() };
        const status = await ipcRenderer.invoke(
          'onboarding:submit',
          openExisting
            ? { mode: 'open', path: input.path }
            : create.checked
              ? {
                  ...input,
                  mode: 'createAt',
                  name: name.value,
                  backup: false,
                  sync: sync.checked,
                }
              : input,
        );
        if (status === 'existing' || status === 'occupied') {
          blocked = status;
          busy = false;
          update();
        }
      }
    } catch (reason) {
      busy = false;
      update();
      showError(reason);
    }
  };
  existing.onclick = () => finish(false, true);
  cancel.onclick = () => finish(true);
  form.onsubmit = event => {
    event.preventDefault();
    return finish(false);
  };
});
