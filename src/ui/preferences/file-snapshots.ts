/** 列出本机最近一天的正文历史，恢复前保存草稿并再次核对版本。 */
import { t } from '../../core/i18n';

export function backupKeywords() {
  return [' ', t('垃圾桶'), t('单文件快照'), t('整库备份'), t('备份与导入'), t('快照与回收站'), 'Anki Markdown'].join(
    ' ',
  );
}

function switchPanels(body: HTMLElement, name: string, titles: string[], groups: HTMLElement[]) {
  const tabs = document.createElement('div');
  tabs.className = 'settings-switch';
  tabs.setAttribute('role', 'radiogroup');
  tabs.setAttribute('aria-label', name);
  body.append(tabs);
  groups.forEach((panel, index) => {
    const label = document.createElement('label');
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = name;
    radio.checked = index === 0;
    panel.hidden = !radio.checked;
    panel.className = 'backup-section';
    panel.id = 'data-' + name + '-' + index;
    radio.setAttribute('aria-controls', panel.id);
    radio.onchange = () => {
      for (const group of groups) group.hidden = group !== panel;
      body.closest('.preference-body')?.scrollTo(0, 0);
    };
    label.append(radio, titles[index]);
    tabs.append(label);
    body.append(panel);
  });
}

export function backupTabs(body: HTMLElement) {
  const panel = () => document.createElement('div');
  const backup = panel();
  const review = panel();
  const markdown = panel();
  switchPanels(body, t('数据'), [t('备份'), t('复习'), 'Markdown'], [backup, review, markdown]);
  const library = panel();
  const files = panel();
  const trash = panel();
  switchPanels(backup, t('快照与回收站'), [t('回收站'), t('单文件快照'), t('整库备份')], [trash, files, library]);
  return { trash, files, library, review, markdown };
}

export function renderFileSnapshots(host: HTMLElement, saveDraft: () => Promise<void>) {
  const hint = document.createElement('p');
  hint.className = 'preference-hint';
  hint.textContent = t('仅在本机保留最近 24 小时的正文和答案，最多列出最新 300 份。');
  const status = document.createElement('p');
  status.className = 'preference-hint';
  status.setAttribute('role', 'status');
  const list = document.createElement('div');
  list.className = 'snapshot-list';
  const reload = document.createElement('button');
  reload.type = 'button';
  reload.textContent = t('刷新');
  const toolbar = document.createElement('div');
  toolbar.className = 'snapshot-toolbar';
  toolbar.append(hint, reload);
  host.append(toolbar, status, list);
  async function load(message = '') {
    reload.disabled = true;
    const expanded = new Set([...list.querySelectorAll('details[open]')].map(group => group.getAttribute('data-card')));
    list.replaceChildren();
    status.textContent = t('正在读取快照…');
    try {
      const rows = await window.reading.request('fileSnapshotList', { limit: 300 });
      status.textContent = message || (rows.length ? '' : t('最近 24 小时没有可恢复的快照。'));
      const groups = new Map<string, HTMLDetailsElement>();
      for (const item of rows) {
        const time = new Date(item.createdAt).toLocaleString();
        let group = groups.get(item.nodeId);
        if (!group) {
          group = document.createElement('details');
          group.dataset.card = item.nodeId;
          group.open = expanded.has(item.nodeId);
          const summary = document.createElement('summary');
          const title = document.createElement('strong');
          title.textContent = item.title || t('未命名');
          const count = document.createElement('span');
          summary.append(title, count);
          group.append(summary);
          list.append(group);
          groups.set(item.nodeId, group);
        }
        const line = document.createElement('div');
        line.className = 'snapshot-version';
        const label = document.createElement('div');
        const stamp = document.createElement('time');
        stamp.textContent = time;
        const preview = document.createElement('div');
        preview.textContent = item.preview;
        label.append(stamp, preview);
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
        group.append(line);
      }
      for (const group of groups.values()) {
        group.querySelector('summary span')!.textContent = t('{0} 个版本', group.childElementCount - 1);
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
