/** 冲突面板内独立的只读区域。展开时才查本机，关闭后忽略在途结果。 */
import type { LibraryConflicts } from '../../core/model';
import { t } from '../../core/i18n';
import { errorText } from '../../core/errors';
import type { PointIssue, PointPageCursor } from '../../core/model';

function line(text: string) {
  const el = document.createElement('div');
  el.className = 'preference-hint';
  el.style.overflowWrap = 'anywhere';
  el.textContent = text;
  return el;
}

function pointRow(issue: PointIssue) {
  const row = document.createElement('details');
  const title = document.createElement('summary');
  const reason =
    issue.status === 'conflict'
      ? t('同一阅读点有多个版本')
      : issue.status === 'missing-history'
        ? t('缺少 {0} 条历史记录', issue.missing.length)
        : issue.status === 'invalid'
          ? t('阅读点记录校验失败')
          : t('尚未应用到本机');
  const names = [...new Set(issue.branches.map(branch => branch.name).filter(Boolean))];
  title.textContent = [issue.title || t('未命名'), issue.cardId, names.slice(0, 3).join(' / ') || issue.pointId, reason]
    .filter(Boolean)
    .join(' · ');
  title.style.overflowWrap = 'anywhere';
  row.append(title);
  if (issue.pointId) row.append(line(t('阅读点编号 · {0}', issue.pointId)));
  if (issue.cardState !== 'active')
    row.append(line(issue.cardState === 'trash' ? t('卡片在回收站中') : t('卡片不存在。')));
  if (issue.local === 'changed') row.append(line(t('本机另有更改')));
  for (const branch of issue.branches) {
    const name = branch.name || t('未命名');
    const label = branch.deleted ? t('删除前名称 · {0}', name) : name;
    const active = branch.adopted ? (branch.deleted ? t('本机已删除此点') : t('当前显示')) : '';
    const position = branch.deleted
      ? ''
      : branch.ranges
        ? [
            branch.section === 'answer' ? t('答案') : t('正文区'),
            t('起止偏移 {0}', branch.ranges.map(r => '[' + r.start + ', ' + r.end + ')').join(' ')),
          ].join(' · ')
        : t('当前无法定位');
    const entry = line([active, label, position, branch.event.slice(0, 10)].filter(Boolean).join(' · '));
    entry.title = branch.event;
    row.append(entry);
  }
  return row;
}

export function readingPointIssues(api: LibraryConflicts = window.syncControls ?? window.reading) {
  const section = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = t('阅读点冲突与待补记录（只读）');
  const status = line('');
  status.setAttribute('role', 'status');
  const body = document.createElement('div');
  const tools = document.createElement('div');
  tools.className = 'sync-topbar';
  const reload = document.createElement('button'),
    more = document.createElement('button');
  reload.type = more.type = 'button';
  reload.textContent = t('刷新');
  more.textContent = t('继续检查');
  more.hidden = true;
  tools.append(reload, more);
  section.append(summary, line(t('已保留各个版本。此处仅供查看。')), tools, status, body);
  let serial = 0,
    count = 0;
  let cursor: PointPageCursor | null = null;
  const load = async (reset: boolean) => {
    const request = ++serial;
    if (reset) {
      cursor = null;
      count = 0;
      body.replaceChildren();
    }
    reload.disabled = more.disabled = true;
    status.classList.remove('error');
    status.textContent = t('正在处理…');
    try {
      const page = await api.syncPointIssues(cursor);
      if (request !== serial || !section.open) return;
      body.append(...page.items.map(pointRow));
      count += page.items.length;
      cursor = page.next;
      status.textContent = cursor
        ? t('已列出 {0} 项，仍有卡片待检查。', count)
        : count
          ? t('共列出 {0} 项。', count)
          : t('未找到阅读点冲突或待补记录。');
    } catch (error) {
      if (request !== serial || !section.open) return;
      status.classList.add('error');
      status.textContent = errorText(error);
    } finally {
      if (request === serial) {
        reload.disabled = more.disabled = false;
        more.hidden = !cursor;
      }
    }
  };
  section.ontoggle = () => {
    if (section.open) void load(true);
    else {
      serial++;
      body.replaceChildren();
    }
  };
  reload.onclick = () => load(true);
  more.onclick = () => load(false);
  return section;
}
