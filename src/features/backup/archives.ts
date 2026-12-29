/** 库内存档列表、左右对比和整库回溯确认。 */

import { errorText } from '../../core/errors';
import { t } from '../../core/i18n';
import {
  defaultArchiveDayStart,
  retentionLimits,
  retentionValue,
  validArchiveDayStart,
} from '../../core/setting-access';
import { describeEvent, fieldTitle, localTime, markDifference, settingName, settingValue } from './archive-labels';

export function renderArchives(
  host: HTMLElement,
  save: () => Promise<void>,
  preferenceHint: (text: string) => HTMLElement,
) {
  const note = preferenceHint('');
  note.className = 'backup-status-banner';
  note.setAttribute('role', 'status');
  note.hidden = true;
  const setNote = (text: string, isError = false) => {
    note.textContent = text;
    note.hidden = !text;
    note.classList.toggle('is-error', isError);
  };
  const list = document.createElement('div');
  list.className = 'archive-list';
  const preview = document.createElement('div');
  preview.className = 'archive-diff-panel';
  preview.hidden = true;
  const controls = document.createElement('div');
  controls.className = 'archive-toolbar';
  host.append(
    controls,
    preferenceHint(
      t('手动存档永久保留。保留期每天按 24 小时计算，与学习日无关。缩短保留范围后，下次清理将删除过期历史。'),
    ),
    note,
    list,
    preview,
  );
  const row = document.createElement('label');
  row.className = 'setting-row';
  const time = document.createElement('input');
  time.type = 'time';
  time.required = true;
  time.disabled = true;
  const key = 'archiveDayStartMinutes';
  const label = t('存档日分界时间');
  time.setAttribute('aria-label', label);
  row.append(label, time);
  const status = preferenceHint('');
  status.setAttribute('role', 'status');
  controls.before(
    row,
    preferenceHint(
      t('按设置的存档日分组。最近 24 小时的存档全部保留，此后每天保留最后一份日常存档。此设置不影响学习日。'),
    ),
    status,
  );
  for (const [key, title] of [
    ['snapshotHours', t('单文件快照保留小时数')],
    ['archiveDays', t('自动存档保留天数')],
    ['protectionCount', t('操作前存档最少保留份数')],
  ] as const) {
    const wrap = document.createElement('label');
    wrap.className = 'setting-row';
    const field = document.createElement('input');
    const [fallback, max] = retentionLimits[key];
    Object.assign(field, {
      type: 'number',
      min: '1',
      max: String(max),
      step: '1',
      required: true,
      disabled: true,
      placeholder: String(fallback),
    });
    field.setAttribute('aria-label', title);
    wrap.append(title, field);
    controls.before(wrap);
    let previous: number = fallback;
    void window.reading
      .request('settingGet', { key })
      .then(value => {
        previous = retentionValue(key, value);
        field.valueAsNumber = previous;
        field.disabled = false;
      })
      .catch(error => {
        status.textContent = errorText(error);
      });
    field.onchange = async () => {
      const value = field.valueAsNumber;
      if (!field.reportValidity()) {
        field.valueAsNumber = previous;
        return;
      }
      if (value === previous) return;
      field.disabled = true;
      try {
        await window.reading.request('settingSet', { key, value });
        previous = value;
        status.textContent = t('保留范围已保存。');
      } catch (error) {
        field.valueAsNumber = previous;
        status.textContent = errorText(error);
      } finally {
        field.disabled = false;
      }
    };
  }
  const offset = new Date().getTimezoneOffset();
  let saved = defaultArchiveDayStart;
  void window.reading
    .request('settingGet', { key })
    .then(value => {
      if (validArchiveDayStart(value)) saved = value;
      time.valueAsNumber = ((saved - offset + 1440) % 1440) * 60000;
      time.disabled = false;
    })
    .catch(error => {
      status.textContent = errorText(error);
    });
  time.onchange = async () => {
    const value = (time.valueAsNumber / 60000 + offset + 1440) % 1440;
    if (!validArchiveDayStart(value) || value === saved) {
      time.valueAsNumber = ((saved - offset + 1440) % 1440) * 60000;
      return;
    }
    time.disabled = true;
    try {
      await window.reading.request('settingSet', { key, value });
      saved = value;
      status.textContent = t('已保存存档日分界时间。');
    } catch (error) {
      time.valueAsNumber = ((saved - offset + 1440) % 1440) * 60000;
      status.textContent = errorText(error);
    } finally {
      time.disabled = false;
    }
  };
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
  function button(parent: HTMLElement, label: string, run: () => Promise<void>, cls = '') {
    const el = document.createElement('button');
    el.type = 'button';
    el.textContent = label;
    if (cls) el.className = cls;
    el.onclick = async () => {
      if (busy) return;
      busy = true;
      el.disabled = true;
      setNote('');
      try {
        await run();
      } catch (error) {
        setNote(errorText(error), true);
      } finally {
        busy = false;
        el.disabled = false;
      }
    };
    parent.append(el);
    return el;
  }
  async function compare(id: string, date: string, offset: number, selected?: string) {
    const result = await window.reading.compareArchive(id, offset, selected);
    list.hidden = true;
    preview.hidden = false;
    preview.replaceChildren();

    const diffHeader = document.createElement('div');
    diffHeader.className = 'archive-diff-header';
    const diffMeta = document.createElement('div');
    diffMeta.className = 'archive-diff-title';
    const diffDate = document.createElement('strong');
    diffDate.textContent = date;
    const diffTotal = document.createElement('span');
    diffTotal.className = 'ui-pill';
    diffTotal.textContent = t('共 {0} 项变化', result.total);
    diffMeta.append(diffDate, diffTotal);
    const diffActions = document.createElement('div');
    diffActions.className = 'archive-diff-actions';
    button(
      diffActions,
      t('回溯整个资料库'),
      async () => {
        if (!window.confirm(t('回溯整个资料库到 {0}？回溯前会自动存档，其他存档保留。', date))) return;
        try {
          await window.reading.importSnapshot('archive:' + id);
        } catch (error) {
          if (/No handler registered/.test(String(error))) throw Error(t('请在主窗口打开这座库后回溯。'));
          throw error;
        }
      },
      'backup-btn-primary',
    );
    button(diffActions, t('关闭'), async () => {
      preview.replaceChildren();
      preview.hidden = true;
      list.hidden = false;
    });
    diffHeader.append(diffMeta, diffActions);
    preview.append(diffHeader);

    const filters = document.createElement('div');
    filters.className = 'archive-filter-bar';
    preview.append(filters);
    const allBtn = button(
      filters,
      t('全部变化'),
      () => compare(id, date, 0),
      'ui-chip' + (selected === undefined ? ' is-active' : ''),
    );
    allBtn.disabled = selected === undefined;
    for (const [group, count] of Object.entries(result.counts)) {
      const chip = button(
        filters,
        (categories[group] ?? group) + ' (' + count + ')',
        () => compare(id, date, 0, group),
        'ui-chip' + (selected === group ? ' is-active' : ''),
      );
      chip.disabled = selected === group;
    }

    const count = selected ? (result.counts[selected] ?? 0) : result.total;
    const next = offset + result.rows.length;
    const rowsHost = document.createElement('div');
    rowsHost.className = 'archive-diff-list';
    if (!result.rows.length) {
      const empty = document.createElement('div');
      empty.className = 'ui-empty-box';
      empty.textContent = t('所选版本与当前版本在此分类下没有差异。');
      rowsHost.append(empty);
    }
    const changes = { add: t('回溯后新增'), remove: t('回溯后移除'), modify: t('回溯后修改') };
    for (const row of result.rows) {
      const details = document.createElement('details');
      details.className = 'archive-diff-item';
      const summary = document.createElement('summary');
      const name = row.group === 'settings' ? settingName(row.key) : row.currentName || row.priorName || row.key;
      const kind = row.relation;
      const relation =
        kind === 'related' ? t('关联卡片') : kind === 'memory' ? t('记忆关系') : kind === 'sibling' ? t('同级') : kind;
      const catTag = document.createElement('span');
      catTag.className = 'archive-diff-cat';
      catTag.textContent = categories[row.group] ?? row.group;
      const titleSpan = document.createElement('span');
      titleSpan.className = 'archive-diff-name';
      titleSpan.textContent = [relation, name, describeEvent(row.group, row.currentEvent ?? row.priorEvent)]
        .filter(Boolean)
        .join(' · ');
      const changeTag = document.createElement('span');
      changeTag.className = 'archive-change-pill';
      changeTag.dataset.change = row.change;
      changeTag.textContent =
        row.group === 'node_assets' && row.change !== 'modify'
          ? row.change === 'add'
            ? t('回溯后恢复引用')
            : t('回溯后移除引用')
          : changes[row.change];
      summary.append(catTag, titleSpan, changeTag);
      summary.title = row.key;

      const bodyWrap = document.createElement('div');
      bodyWrap.className = 'archive-diff-body';
      const keyLine = document.createElement('div');
      keyLine.className = 'archive-diff-key';
      keyLine.textContent = row.key;
      const pair = document.createElement('div');
      pair.className = 'archive-diff-grid';
      for (const [title, text, label, event, absent, sideKey] of [
        [t('当前版本'), row.now, row.currentName, row.currentEvent, row.change === 'add', 'current'],
        [t('所选版本'), row.then, row.priorName, row.priorEvent, row.change === 'remove', 'selected'],
      ] as const) {
        const cell = document.createElement('div');
        cell.className = 'archive-diff-pane is-' + sideKey;
        const paneHead = document.createElement('div');
        paneHead.className = 'archive-diff-pane-head';
        paneHead.textContent = title;
        const paneBody = document.createElement('div');
        paneBody.className = 'archive-diff-pane-body';
        cell.append(paneHead, paneBody);
        if (absent) {
          const emptyNote = document.createElement('span');
          emptyNote.className = 'preference-hint';
          emptyNote.textContent =
            row.group === 'node_assets'
              ? t('此版本没有这条引用')
              : row.group === 'settings'
                ? t('（未设置）')
                : t('此版本中不存在');
          paneBody.append(emptyNote);
          pair.append(cell);
          continue;
        }
        if (label) {
          const lbl = document.createElement('div');
          lbl.className = 'archive-diff-sublabel';
          lbl.textContent = label;
          paneBody.append(lbl);
        }
        if (row.group === 'node_assets' && text === '✓') {
          paneBody.append(t('此版本保留这条引用'));
          pair.append(cell);
          continue;
        }
        if (row.group === 'settings') {
          markDifference(
            paneBody,
            settingValue(row.key, text),
            settingValue(row.key, title === t('当前版本') ? row.then : row.now),
          );
          pair.append(cell);
          continue;
        }
        if (row.fields?.length) {
          for (const item of row.fields) {
            const part = document.createElement('div');
            part.className = 'archive-diff-field';
            const heading = document.createElement('strong');
            const parameter = row.group === 'deck_settings';
            heading.textContent = parameter ? settingName(item.field) : fieldTitle(item.field);
            const val = document.createElement('div');
            val.className = 'archive-diff-field-val';
            const current = title === t('当前版本');
            const show = (value: string) =>
              parameter ? (value === '—' ? t('（未设置）') : settingValue(item.field, value)) : value;
            markDifference(val, show(current ? item.now : item.then), show(current ? item.then : item.now));
            part.append(heading, val);
            paneBody.append(part);
          }
          pair.append(cell);
          continue;
        }
        if (event) {
          const evLine = document.createElement('div');
          evLine.className = 'archive-diff-event';
          evLine.textContent = describeEvent(row.group, event);
          paneBody.append(evLine);
          if (event.dueBefore != null) {
            const d1 = document.createElement('div');
            d1.className = 'preference-hint';
            d1.textContent = t('操作前到期时间 {0}', localTime(event.dueBefore));
            paneBody.append(d1);
          }
          if (event.dueAfter != null) {
            const d2 = document.createElement('div');
            d2.className = 'preference-hint';
            d2.textContent = t('操作后到期时间 {0}', localTime(event.dueAfter));
            paneBody.append(d2);
          }
        }
        const other = title === t('当前版本') ? row.then : row.now;
        const body = event ? document.createElement('details') : paneBody;
        if (event) {
          body.className = 'archive-diff-raw';
          const raw = document.createElement('summary');
          raw.textContent = t('原始记录差异');
          body.append(raw);
          paneBody.append(body);
        }
        markDifference(body, text, other);
        pair.append(cell);
      }
      bodyWrap.append(keyLine, pair);
      details.append(summary, bodyWrap);
      rowsHost.append(details);
    }
    preview.append(rowsHost);

    if (result.rows.length || offset > 0) {
      const pager = document.createElement('div');
      pager.className = 'archive-diff-pager';
      if (offset > 0) button(pager, t('上一页'), () => compare(id, date, Math.max(0, offset - 30), selected));
      const rangeInfo = document.createElement('span');
      rangeInfo.className = 'preference-hint';
      rangeInfo.textContent = t('第 {0}–{1} 项，共 {2} 项', offset + 1, next, count);
      pager.append(rangeInfo);
      if (next < count) button(pager, t('下一页'), () => compare(id, date, next, selected));
      preview.append(pager);
    }
  }
  async function refresh(action: 'list' | 'manual' | 'delete', id?: string) {
    const rows = await window.reading.archives(action, id);
    preview.replaceChildren();
    preview.hidden = true;
    list.hidden = false;
    list.replaceChildren();
    setNote('');
    if (!rows.length) {
      const empty = document.createElement('div');
      empty.className = 'ui-empty-box';
      empty.textContent = t('还没有存档。');
      list.append(empty);
      return;
    }
    for (const item of rows) {
      const card = document.createElement('div');
      card.className = 'archive-card';
      const meta = document.createElement('div');
      meta.className = 'archive-card-meta';
      const badge = document.createElement('span');
      badge.className = 'archive-badge';
      badge.dataset.reason = item.reason;
      badge.textContent = reasons[item.reason];
      const date = new Date(item.at).toLocaleString();
      const timeEl = document.createElement('time');
      timeEl.className = 'archive-time';
      timeEl.textContent = date;
      meta.append(badge, timeEl);
      const actions = document.createElement('div');
      actions.className = 'archive-card-actions';
      button(actions, t('比较并回溯'), () => compare(item.id, date, 0));
      if (item.reason === 'manual')
        button(
          actions,
          t('删除存档'),
          async () => {
            if (window.confirm(t('确定删除这份手动存档？其他版本不受影响。'))) await refresh('delete', item.id);
          },
          'ui-btn-danger',
        );
      card.append(meta, actions);
      list.append(card);
    }
  }
  button(
    controls,
    t('手动存档'),
    async () => {
      await save();
      await refresh('manual');
    },
    'backup-btn-primary',
  );
  button(
    controls,
    t('以此端为准强制同步各端'),
    async () => {
      try {
        await window.reading.forceSync();
      } catch (error) {
        if (/No handler registered/.test(String(error))) throw Error(t('请在主窗口打开这座库后操作。'));
        throw error;
      }
    },
    'ui-btn-warn',
  );
  void refresh('list').catch(error => {
    setNote(errorText(error), true);
  });
}
