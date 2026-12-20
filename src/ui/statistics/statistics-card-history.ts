/** 卡片历史按类别分页，切换筛选或关闭卡片时作废此前发出的在途请求。 */
import { t } from '../../core/i18n';
import type { CardInfoPayload } from '../../core/model';
import type { CardInfoHost } from './statistics-card';

type Page = Pick<CardInfoPayload, 'history' | 'total'>;
type Category = 'all' | 'review' | 'todo' | 'operation';

export function renderCardHistory(
  section: HTMLElement,
  host: CardInfoHost,
  data: CardInfoPayload,
  sequence: number,
  horizon: number,
): void {
  const labels = { all: t('总记录'), review: t('复习记录'), todo: t('待办记录'), operation: t('操作记录') };
  const toolbar = host.el('div', '', 'statistics-toolbar');
  const select = document.createElement('select');
  select.className = 'card-history-category';
  select.setAttribute('aria-label', t('类别'));
  for (const [value, label] of Object.entries(labels)) select.append(new Option(label, value));
  const count = host.el('span');
  count.setAttribute('aria-live', 'polite');
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.textContent = t('重试');
  retry.hidden = true;
  toolbar.append(select, count, retry);
  const scroll = host.el('div', '', 'statistics-history');
  const table = document.createElement('table');
  const head = document.createElement('thead');
  const header = document.createElement('tr');
  for (const name of [t('日期'), t('类别'), t('类型'), t('评价'), t('间隔'), 'D', t('用时'), t('状态'), t('操作')])
    header.append(host.el('th', name));
  head.append(header);
  const body = document.createElement('tbody');
  table.append(head, body);
  scroll.append(table);
  const sentinel = host.el('div', '', 'card-history-sentinel');
  section.append(toolbar, scroll, sentinel);
  const types = [t('新卡'), t('学习'), t('复习'), t('重新学习')];
  const ratings: Record<number, string> = { 1: t('重来'), 2: t('困难'), 3: t('良好'), 4: t('简单') };
  const styles = ['is-new', 'is-learn', 'is-review', 'is-relearn'];
  const root = host.embedded ?? host.content;
  let generation = 0,
    loaded = 0,
    total = 0,
    loading = false,
    disposed = false;
  const observer = new IntersectionObserver(() => void loadMore(), { root, rootMargin: '160px' });
  function append(page: Page) {
    for (const row of page.history) {
      const tr = document.createElement('tr');
      tr.dataset.id = row.id;
      tr.dataset.category = row.category;
      const review = row.kind === 'review';
      const badge = host.el(
        'span',
        review ? (types[row.type ?? -1] ?? '—') : row.label || t('排程变更'),
        'card-type ' + (review ? styles[row.type ?? 0] : 'is-event'),
      );
      const type = host.el('td');
      type.append(badge);
      const days = row.intervalDays;
      const interval =
        days == null ? '—' : days >= 1 ? t('{0} 天', host.number(days)) : t('{0} 分', host.number(days * 1440));
      const groupId = typeof row.groupId === 'string' ? row.groupId : '';
      const opLabel = review
        ? row.rating != null && ratings[row.rating]
          ? `${t('复习评分')} · ${ratings[row.rating]}`
          : t('复习评分')
        : row.label || t('排程变更');
      const opCell = host.el('td', opLabel);
      if (groupId) {
        tr.dataset.groupId = groupId;
        opCell.title = groupId;
      }
      tr.append(
        host.el('td', host.date(row.at)),
        host.el('td', labels[row.category]),
        type,
        host.el('td', review && [1, 2, 3, 4].includes(row.rating) ? String(row.rating) : '—'),
        host.el('td', interval),
        host.el('td', row.difficulty == null ? '—' : host.number(((row.difficulty - 1) / 9) * 100) + '%'),
        host.el('td', row.seconds == null ? '—' : t('{0} 秒', host.number(row.seconds))),
        host.el('td', row.undone ? t('已撤销') : ''),
        opCell,
      );
      body.append(tr);
    }
    loaded += page.history.length;
    total = page.total;
    count.textContent = loaded + ' / ' + total;
    observer.unobserve(sentinel);
    if (page.history.length && loaded < total) observer.observe(sentinel);
  }
  const current = (token: number) => !disposed && sequence === host.sequence && generation === token;
  async function load(force = false) {
    const token = generation;
    if (!current(token) || loading || (!force && (loaded >= total || !retry.hidden))) return;
    loading = true;
    retry.hidden = true;
    try {
      const page = await host.request<Page>('cardInfo', {
        id: data.id,
        horizon,
        category: select.value as Category,
        offset: loaded,
      });
      if (current(token)) append(page);
    } catch (error) {
      if (current(token)) {
        retry.hidden = false;
        retry.title = error instanceof Error ? error.message : String(error);
      }
    } finally {
      if (current(token)) loading = false;
    }
  }
  function loadMore() {
    if (!sentinel.isConnected || !sentinel.getClientRects().length) return;
    const bounds = root.getBoundingClientRect(),
      position = sentinel.getBoundingClientRect();
    if (position.top <= bounds.bottom + 160 && position.bottom >= bounds.top) void load();
  }
  select.onchange = () => {
    generation++;
    observer.disconnect();
    loading = false;
    loaded = total = 0;
    count.textContent = '';
    body.replaceChildren();
    void load(true);
  };
  retry.onclick = () => void load(true);
  root.addEventListener('scroll', loadMore, { passive: true });
  host.historyCleanup = () => {
    disposed = true;
    observer.disconnect();
    root.removeEventListener('scroll', loadMore);
  };
  append(data);
}
