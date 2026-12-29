import { ipcRenderer } from 'electron';

/** 各窗口保留用户选择，只有跟随系统时才按媒体查询解析实际颜色。 */
const light = window.matchMedia('(prefers-color-scheme: light)');
let mode = new URLSearchParams(location.search).get('theme') ?? 'dark';

function paint() {
  const root = document.documentElement;
  if (!root) return;
  root.dataset.themeMode = mode;
  root.dataset.theme = mode === 'light' || (mode === 'system' && light.matches) ? 'light' : 'dark';
}

export function applyWindowTheme(value: unknown) {
  mode = value === 'light' || value === 'system' ? value : 'dark';
  paint();
}

window.addEventListener('DOMContentLoaded', paint, { once: true });
light.addEventListener('change', () => {
  if (mode === 'system') paint();
});
ipcRenderer.on('reading:theme', (_event, value) => applyWindowTheme(value));

function paintGradeStyle(value: unknown) {
  if (document.documentElement)
    document.documentElement.dataset.darkGradeStyle =
      typeof value === 'string' && /^s[1-4]$/.test(value) ? value : 's3';
}
export function installGradeStyle() {
  let changed = false;
  ipcRenderer.on('reading:grade-style', (_event, value) => {
    changed = true;
    paintGradeStyle(value);
  });
  window.addEventListener(
    'DOMContentLoaded',
    async () => {
      const value = await ipcRenderer.invoke('reading:ui-state-get', 'darkGradeStyle').catch(() => null);
      if (!changed) paintGradeStyle(value);
    },
    { once: true },
  );
}
