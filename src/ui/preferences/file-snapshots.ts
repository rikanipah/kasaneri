/** 列出本机最近一天的正文历史，恢复前保存草稿并再次核对版本。 */
import { t } from '../../core/i18n';

export function backupKeywords() {
  return [' ', t('垃圾桶'), t('单文件快照'), t('备份与导入')].join(' ');
}

export function renderFileSnapshots(host: HTMLElement, saveDraft: () => Promise<void>) {
  const hint = document.createElement('p');
  hint.className = 'preference-hint';
  hint.textContent = t('仅在本机保留最近 24 小时的正文和答案，最多列出最新 300 份。');
  const status = document.createElement('p');
  status.className = 'preference-hint';
  status.setAttribute('role', 'status');
  const list = document.createElement('div');
  list.style.maxHeight = '18rem';
  list.style.overflow = 'auto';
  const reload = document.createElement('button');
  reload.type = 'button';
  reload.textContent = t('刷新');
  host.append(hint, reload, status, list);
  async function load(message = '') {
    reload.disabled = true;
    list.replaceChildren();
    status.textContent = t('正在读取快照…');
    try {
      const rows = await window.reading.request('fileSnapshotList', { limit: 300 });
      status.textContent = message || (rows.length ? '' : t('最近 24 小时没有可恢复的快照。'));
      for (const item of rows) {
        const line = document.createElement('div');
        line.className = 'preference-optimize';
        const label = document.createElement('span');
        label.style.overflowWrap = 'anywhere';
        const time = new Date(item.createdAt).toLocaleString();
        label.textContent = [item.title, time, item.preview].filter(Boolean).join(' · ');
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = t('恢复');
        button.onclick = async () => {
          if (
            reload.disabled ||
            !window.confirm(t('恢复「{0}」在 {1} 的正文和答案？其他卡片和学习进度保持不变。', item.title, time))
          )
            return;
          reload.disabled = true;
          list.inert = true;
          status.textContent = t('正在恢复快照…');
          try {
            await saveDraft();
            if (!host.isConnected) return;
            const { id, nodeId, revision } = item;
            const result = await window.reading.request('fileSnapshotRestore', { id, nodeId, revision });
            await load(result.changed ? t('已恢复正文和答案。') : t('内容相同，无需恢复。'));
          } catch (e) {
            status.textContent = t('恢复快照失败：{0}', String(e));
          } finally {
            list.inert = false;
            reload.disabled = false;
          }
        };
        line.append(label, button);
        list.append(line);
      }
    } catch (e) {
      status.textContent = t('读取快照失败：{0}', String(e));
    } finally {
      reload.disabled = false;
    }
  }
  reload.onclick = () => void load();
  void load();
}
