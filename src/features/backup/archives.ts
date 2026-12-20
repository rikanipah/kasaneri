/** 库内存档列表、左右对比和整库回溯确认。 */
import { t } from '../../core/i18n';
import { errorText } from '../../core/errors';

export function renderArchives(
  host: HTMLElement,
  save: () => Promise<void>,
  preferenceHint: (text: string) => HTMLElement,
) {
  const note = preferenceHint('');
  const list = document.createElement('div');
  const preview = document.createElement('div');
  const controls = document.createElement('div');
  controls.className = 'preference-optimize';
  host.append(controls, preferenceHint(t('手动存档永久保留，自动存档保留 7 天。')), note, list, preview);
  const reasons = {
    manual: t('手动存档'),
    daily: t('日常自动存档'),
    restore: t('回溯前'),
    upgrade: t('升级前'),
    force: t('强制同步前'),
  };
  let busy = false;
  const categories: Record<string, string> = {
    nodes: t('卡片与目录'),
    card_relations: t('卡片关系'),
    system_folders: t('体系目录'),
    system_cards: t('体系归属'),
    review_decks: t('复习牌组'),
    review_cards: t('复习排程'),
    reading_state: t('阅读排程'),
    assets: t('附件'),
    node_assets: t('附件引用'),
    node_tags: t('标签'),
    deck_settings: t('牌组参数'),
    settings: t('学习设置'),
    review_log: t('评分记录'),
    reading_log: t('阅读记录'),
    study_operations: t('学习操作'),
  };
  function button(parent: HTMLElement, label: string, run: () => Promise<void>) {
    const el = document.createElement('button');
    el.type = 'button';
    el.textContent = label;
    el.onclick = async () => {
      if (busy) return;
      busy = true;
      el.disabled = true;
      note.textContent = '';
      try {
        await run();
      } catch (error) {
        note.textContent = errorText(error);
      } finally {
        busy = false;
        el.disabled = false;
      }
    };
    parent.append(el);
  }
  async function compare(id: string, date: string, offset: number) {
    const result = await window.reading.compareArchive(id, offset);
    list.hidden = true;
    preview.replaceChildren(preferenceHint(date + ' · ' + t('共 {0} 项变化', result.total)));
    button(preview, t('关闭'), async () => {
      preview.replaceChildren();
      list.hidden = false;
    });
    button(preview, t('回溯整个资料库'), async () => {
      if (!window.confirm(t('回溯整个资料库到 {0}？回溯前会自动存档，其他存档保留。', date))) return;
      try {
        await window.reading.importSnapshot('archive:' + id);
      } catch (error) {
        if (/No handler registered/.test(String(error))) throw Error(t('请在主窗口打开这座库后回溯。'));
        throw error;
      }
    });
    let start = 0;
    for (const [group, count] of Object.entries(result.counts)) {
      const index = start;
      button(preview, (categories[group] ?? group) + ' (' + count + ')', () => compare(id, date, index));
      start += count;
    }
    for (const row of result.rows) {
      const details = document.createElement('details');
      const summary = document.createElement('summary');
      summary.textContent = (categories[row.group] ?? row.group) + ' · ' + row.key;
      const pair = document.createElement('div');
      pair.style.cssText = 'display:grid;grid-template-columns:1fr 1fr;gap:12px';
      for (const [title, text] of [
        [t('当前版本'), row.now],
        [t('所选版本'), row.then],
      ] as const) {
        const cell = document.createElement('div');
        cell.style.cssText = 'min-width:0;white-space:pre-wrap;overflow-wrap:anywhere';
        const other = title === t('当前版本') ? row.then : row.now;
        let start = 0,
          end = 0;
        while (start < text.length && text[start] === other[start]) start++;
        while (end < Math.min(text.length, other.length) - start && text.at(-1 - end) === other.at(-1 - end)) end++;
        const mark = document.createElement('mark');
        mark.textContent = text.slice(start, text.length - end);
        cell.append(title + '\n' + text.slice(0, start), mark, text.slice(text.length - end));
        pair.append(cell);
      }
      details.append(summary, pair);
      preview.append(details);
    }
    const next = offset + result.rows.length;
    if (next < result.total) button(preview, t('下一页'), () => compare(id, date, next));
  }
  async function refresh(action: 'list' | 'manual' | 'delete', id?: string) {
    const rows = await window.reading.archives(action, id);
    preview.replaceChildren();
    list.hidden = false;
    list.replaceChildren();
    note.textContent = rows.length ? '' : t('还没有存档。');
    for (const item of rows) {
      const line = document.createElement('div');
      line.className = 'preference-optimize';
      const date = new Date(item.at).toLocaleString();
      const label = document.createElement('span');
      label.textContent = reasons[item.reason] + ' · ' + date;
      line.append(label);
      button(line, t('比较并回溯'), () => compare(item.id, date, 0));
      if (item.reason === 'manual')
        button(line, t('删除存档'), async () => {
          if (window.confirm(t('确定删除这份手动存档？其他版本不受影响。'))) await refresh('delete', item.id);
        });
      list.append(line);
    }
  }
  button(controls, t('手动存档'), async () => {
    await save();
    await refresh('manual');
  });
  button(controls, t('以此端为准强制同步各端'), async () => {
    try {
      await window.reading.forceSync();
    } catch (error) {
      if (/No handler registered/.test(String(error))) throw Error(t('请在主窗口打开这座库后操作。'));
      throw error;
    }
  });
  void refresh('list').catch(error => {
    note.textContent = errorText(error);
  });
}
