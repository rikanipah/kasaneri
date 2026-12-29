/** 列出本机最近一天的正文历史，恢复前保存草稿并再次核对版本。 */
import { t } from '../../core/i18n';
import { diffTextSegments } from '../../core/text-diff';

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

function highlight(text: string, other: string) {
  const body = document.createElement('div');
  if (!text) {
    body.textContent = t('（内容为空）');
    body.className = 'preference-hint';
    return body;
  }
  for (const segment of diffTextSegments(text, other)) {
    if (!segment.changed) {
      body.append(segment.text);
      continue;
    }
    const mark = document.createElement('mark');
    mark.textContent = segment.text;
    body.append(mark);
  }
  return body;
}

function comparePanel(current: { content: string; answer: string }, selected: { content: string; answer: string }) {
  const panel = document.createElement('section');
  panel.className = 'snapshot-compare';
  const pair = document.createElement('div');
  pair.className = 'snapshot-pair';
  for (const [name, value, other, sideKey] of [
    [t('当前版本'), current, selected, 'current'],
    [t('所选版本'), selected, current, 'selected'],
  ] as const) {
    const side = document.createElement('div');
    side.className = 'snapshot-pane is-' + sideKey;
    const heading = document.createElement('div');
    heading.className = 'snapshot-pane-head';
    heading.textContent = name;
    const body = document.createElement('div');
    body.className = 'snapshot-pane-body';
    for (const key of ['content', 'answer'] as const) {
      const block = document.createElement('div');
      block.className = 'snapshot-field';
      const caption = document.createElement('div');
      caption.className = 'snapshot-field-label';
      caption.textContent = key === 'content' ? t('正文') : t('答案');
      block.append(caption, highlight(value[key], other[key]));
      body.append(block);
    }
    side.append(heading, body);
    pair.append(side);
  }
  panel.append(pair);
  return panel;
}

export function renderFileSnapshots(host: HTMLElement, saveDraft: () => Promise<void>) {
  const hint = document.createElement('p');
  hint.className = 'preference-hint';
  hint.textContent = t('正文和答案快照仅保留在本机。');
  const status = document.createElement('div');
  status.className = 'backup-status-banner';
  status.setAttribute('role', 'status');
  status.hidden = true;
  const setStatus = (text: string, isError = false) => {
    status.textContent = text;
    status.hidden = !text;
    status.classList.toggle('is-error', isError);
  };
  const search = document.createElement('input');
  search.type = 'search';
  search.className = 'ui-search-input';
  search.placeholder = t('搜索卡片标题或快照内容…');
  const countBadge = document.createElement('span');
  countBadge.className = 'ui-pill';
  countBadge.hidden = true;
  const reload = document.createElement('button');
  reload.type = 'button';
  reload.textContent = t('刷新');
  const toolbar = document.createElement('div');
  toolbar.className = 'snapshot-toolbar';
  toolbar.append(search, countBadge, reload);
  const list = document.createElement('div');
  list.className = 'snapshot-list';
  host.append(toolbar, hint, status, list);

  type SnapshotRow = {
    id: string;
    nodeId: string;
    revision: number;
    title: string;
    preview: string;
    createdAt: number;
  };
  let allRows: SnapshotRow[] = [];

  const renderList = (expanded = new Set<string>()) => {
    list.replaceChildren();
    if (!allRows.length) {
      const empty = document.createElement('div');
      empty.className = 'ui-empty-box';
      empty.textContent = t('保留期内没有可恢复的快照。');
      list.append(empty);
      return;
    }
    const q = search.value.trim().toLowerCase();
    const filtered = q
      ? allRows.filter(
          item => (item.title || '').toLowerCase().includes(q) || (item.preview || '').toLowerCase().includes(q),
        )
      : allRows;
    if (!filtered.length) {
      const empty = document.createElement('div');
      empty.className = 'ui-empty-box';
      empty.textContent = t('没有匹配的快照记录。');
      list.append(empty);
      return;
    }
    const groups = new Map<string, { details: HTMLDetailsElement; body: HTMLElement; count: number; latest: string }>();
    for (const item of filtered) {
      const time = new Date(item.createdAt).toLocaleString();
      let entry = groups.get(item.nodeId);
      if (!entry) {
        const group = document.createElement('details');
        group.className = 'snapshot-group';
        group.dataset.card = item.nodeId;
        group.open = expanded.has(item.nodeId) || Boolean(q);
        const summary = document.createElement('summary');
        const titleWrap = document.createElement('div');
        titleWrap.className = 'snapshot-group-title';
        const title = document.createElement('strong');
        title.textContent = item.title || t('未命名');
        const latestEl = document.createElement('time');
        latestEl.textContent = time;
        titleWrap.append(title, latestEl);
        const count = document.createElement('span');
        count.className = 'ui-pill';
        summary.append(titleWrap, count);
        const body = document.createElement('div');
        body.className = 'snapshot-group-body';
        group.append(summary, body);
        list.append(group);
        entry = { details: group, body, count: 0, latest: time };
        groups.set(item.nodeId, entry);
      }
      entry.count++;
      const line = document.createElement('div');
      line.className = 'snapshot-version';
      const label = document.createElement('div');
      label.className = 'snapshot-version-meta';
      const stamp = document.createElement('time');
      stamp.textContent = time;
      const preview = document.createElement('div');
      preview.className = 'snapshot-version-preview';
      preview.textContent = item.preview || t('（内容为空）');
      label.append(stamp, preview);
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = t('比较并恢复');
      button.onclick = async () => {
        if (reload.disabled) return;
        list.querySelector('.snapshot-compare')?.remove();
        const { id, nodeId, revision } = item;
        const selection = { id, nodeId, revision };
        reload.disabled = true;
        list.inert = true;
        setStatus(t('正在读取快照…'));
        try {
          const diff = await window.reading.request('fileSnapshotCompare', selection);
          if (!host.isConnected || !line.isConnected) return;
          setStatus('');
          const panel = comparePanel(diff.current, diff.selected);
          const footer = document.createElement('div');
          footer.className = 'snapshot-compare-foot';
          const prompt = document.createElement('p');
          prompt.className = 'preference-hint';
          prompt.textContent = diff.same
            ? t('内容相同，无需恢复。')
            : t('恢复「{0}」在 {1} 的正文和答案？其他卡片和学习进度保持不变。', item.title, time);
          const actions = document.createElement('div');
          actions.className = 'snapshot-compare-actions';
          const cancel = document.createElement('button');
          cancel.type = 'button';
          cancel.textContent = t('取消');
          cancel.onclick = () => {
            panel.remove();
            button.focus();
          };
          actions.append(cancel);
          if (!diff.same) {
            const restore = document.createElement('button');
            restore.type = 'button';
            restore.className = 'backup-btn-primary';
            restore.textContent = t('确认恢复正文和答案');
            restore.onclick = async () => {
              if (reload.disabled || !panel.isConnected) return;
              reload.disabled = true;
              list.inert = true;
              setStatus(t('正在恢复快照…'));
              try {
                await saveDraft();
                if (!host.isConnected) return;
                const result = await window.reading.request('fileSnapshotRestore', selection);
                await load(result.changed ? t('已恢复正文和答案。') : t('内容相同，无需恢复。'));
              } catch (e) {
                panel.remove();
                setStatus(t('恢复快照失败：{0}', String(e)), true);
              } finally {
                list.inert = false;
                reload.disabled = false;
              }
            };
            actions.append(restore);
          }
          footer.append(prompt, actions);
          panel.append(footer);
          line.after(panel);
          panel.scrollIntoView({ block: 'nearest' });
        } catch (e) {
          setStatus(t('读取快照失败：{0}', String(e)), true);
        } finally {
          list.inert = false;
          reload.disabled = false;
        }
      };
      line.append(label, button);
      entry.body.append(line);
    }
    for (const entry of groups.values()) {
      entry.details.querySelector('summary .ui-pill')!.textContent = t('{0} 个版本', entry.count);
    }
  };

  async function load(message = '') {
    reload.disabled = true;
    const expanded = new Set(
      [...list.querySelectorAll('details[open]')].map(group => group.getAttribute('data-card') || ''),
    );
    setStatus(t('正在读取快照…'));
    try {
      allRows = await window.reading.request('fileSnapshotList', {});
      countBadge.textContent = t('共 {0} 份', allRows.length);
      countBadge.hidden = !allRows.length;
      setStatus(message);
      renderList(expanded);
    } catch (e) {
      setStatus(t('读取快照失败：{0}', String(e)), true);
    } finally {
      reload.disabled = false;
    }
  }
  search.oninput = () => renderList();
  reload.onclick = () => void load();
  void load();
}
