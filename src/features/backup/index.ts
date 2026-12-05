import { getLocale, t } from '../../core/i18n';
import { preferenceHint } from '../../ui/preference-kit';
import { errorText } from '../../core/errors';

export const manifest = {
  id: 'backup',
  title: '备份',
  publicExports: ["manifest", "BackupHelpers", "renderBackup"],
  provides: ['BackupTab'],
  consumes: [],
  emits: [],
  listens: [],
} as const;

export type BackupHelpers = {
  hint: (text: string) => void;
};

export function renderBackup(host: HTMLElement, helpers: BackupHelpers): void {
  const { hint } = helpers;
  hint(t('自动备份 = 定时把 data\\library 的完整快照导出到你选的文件夹（内容与「导出快照」一致：数据库 + 附件 + 缓存）。建议放到另一块磁盘或网盘同步目录。'));
  const status = preferenceHint(t('正在读取备份设置…'));
  host.append(status);
  const render = (state: any) => {
    const last = state.config.lastAt ? new Date(state.config.lastAt).toLocaleString(getLocale()) : t('从未');
    const keep = Number(state.config.keepLast || 0);
    const pruned = state.status?.pruned ? t('（刚清理 {0} 份旧备份）', state.status.pruned) : '';
    const error = state.status?.error ? t(' · 最近错误：{0}', state.status.error) : '';
    status.textContent = t('文件夹：{0} · 间隔 {1} 小时 · 上次备份 {2} · 保留 {3}{4}{5}{6}',
      state.config.folder || t('未选择'), state.config.intervalHours || 24, last,
      keep > 0 ? t('最近 {0} 份', keep) : t('全部'), pruned, state.config.enabled ? t(' · 已启用') : t(' · 未启用'), error);
  };
  const row = (label: string, control: HTMLElement) => {
    const line = document.createElement('label');
    line.className = 'setting-row';
    const text = document.createElement('span');
    text.textContent = label;
    line.append(text, control);
    host.append(line);
  };
  const enable = document.createElement('input'); enable.type = 'checkbox';
  const interval = document.createElement('input'); interval.type = 'number'; interval.min = '1'; interval.max = '720';

  const keepLast = document.createElement('input'); keepLast.type = 'number'; keepLast.min = '0'; keepLast.max = '3650';
  const apply = async (patch: Record<string, unknown>) => {
    try {
      render(await window.reading.backupConfigure({
        enabled: enable.checked,
        intervalHours: Math.max(1, Math.min(720, Number(interval.value) || 24)),
        keepLast: Math.max(0, Math.min(3650, Math.floor(Number(keepLast.value) || 0))),
        ...patch,
      }));
    } catch (reason) {
      status.textContent = errorText(reason);
    }
  };
  enable.onchange = () => void apply({});
  interval.onchange = () => void apply({});
  keepLast.onchange = () => void apply({});
  row(t('启用自动备份'), enable);
  row(t('间隔（小时）'), interval);
  row(t('保留份数（0 = 不清理）'), keepLast);
  const actions = document.createElement('div'); actions.className = 'preference-optimize';
  const choose = document.createElement('button'); choose.type = 'button'; choose.textContent = t('选择文件夹…');
  choose.onclick = () => void (async () => {
    try { render(await window.reading.backupChooseFolder()); } catch (reason) { status.textContent = String(reason); }
  })();
  const now = document.createElement('button'); now.type = 'button'; now.textContent = t('立即备份');
  now.onclick = () => void (async () => {
    now.disabled = true;
    try {
      const state: any = await window.reading.backupNow();
      status.textContent = state.result?.ok
        ? t('已备份到：{0}', state.result.path)
        : t('备份失败：{0}', state.result?.error || state.status?.error || t('未知错误'));
    } catch (reason) {
      status.textContent = errorText(reason);
    } finally { now.disabled = false; }
  })();
  const openFolder = document.createElement('button'); openFolder.type = 'button'; openFolder.textContent = t('打开备份文件夹');
  openFolder.onclick = () => void (async () => {
    try {
      const state: any = await window.reading.backupStatus();
      if (state.config.folder) await window.reading.request('openPath', { path: state.config.folder });
    } catch {  }
  })();
  actions.append(choose, now, openFolder);
  host.append(actions);
  void (async () => {
    try {
      const state: any = await window.reading.backupStatus();
      enable.checked = !!state.config.enabled;
      interval.value = String(state.config.intervalHours || 24);
      keepLast.value = String(state.config.keepLast == null ? 14 : state.config.keepLast);
      render(state);
    } catch (reason) {
      status.textContent = errorText(reason);
    }
  })();
  hint(t('备份文件是普通文件夹（Kasaneri-快照-<时间>），可以直接拷贝到另一台机器用「导入快照」恢复。')
    + t('「保留份数」= 备份文件夹里最多留几份快照，超出时自动删最旧的；只删带 manifest.json 的快照目录，同文件夹里的其他内容不动。填 0 表示不清理。'));
}
