import { t, getLocale } from '../../core/i18n';
import type { TrashRequest } from '../../core/model';
// 垃圾桶面板与恢复操作。
// 删除 = 软删除 + trash 条目；这里做「列表 / 恢复 / 彻底删除 / 立即清理」。
// 清理策略见 database.ts trashCleanup()：超过保留天数即永久删除。
const el = (tag: string, text = '', className = '') => {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  return node;
};

export interface TrashItem {
  nodeId: string;
  deletedAt: number;
  parentId: string | null;
  kind: string;
  title: string;
  content?: string;
  answer?: string;
  parentTitle?: string;
  childCount?: number;
  batchRootId?: string;
  batchStamp?: number;
}

export class TrashDialog {
  private dialog = document.createElement('dialog');
  private body = document.createElement('div');
  private list = document.createElement('div');
  private note = el('p', '', 'preference-hint trash-footer-note');
  private sequence = 0;
  private query = '';
  private kindFilter = 'all';

  constructor(
    private change: TrashRequest,
    private request: (action: 'trashList', payload: { limit: number }) => Promise<TrashItem[]>,
    private onRestore: (id: string, parentId: string | null) => void,
  ) {
    this.dialog.id = 'trash';
    this.body.className = 'trash-body';
    const header = el('div', '', 'statistics-heading trash-dialog-head');
    header.append(el('h3', t('垃圾桶')));
    this.body.append(header, this.list, this.note);

    const footer = el('div', '', 'dialog-actions');
    const closeButton = el('button', t('关闭')) as HTMLButtonElement;
    closeButton.onclick = () => {
      this.sequence++;
      this.dialog.close();
    };
    footer.append(closeButton);
    this.dialog.append(this.body, footer);
    document.body.append(this.dialog);
  }

  async open() {
    this.query = '';
    this.kindFilter = 'all';
    const sequence = ++this.sequence;
    await this.render(sequence);
    if (sequence === this.sequence && !this.dialog.open) this.dialog.showModal();
  }

  private async render(sequence: number) {
    const items: TrashItem[] = await this.request('trashList', { limit: 300 });
    if (sequence !== this.sequence) return;
    this.list.replaceChildren();
    const heading = el('div', '', 'trash-heading');
    const countBadge = el('span', t('共 {0} 项（新的在前）', items.length), 'trash-count-pill');
    heading.append(countBadge);
    const cleanup = el('button', t('立即清理')) as HTMLButtonElement;
    cleanup.onclick = () =>
      void (async () => {
        cleanup.disabled = true;
        try {
          const result = await this.change('trashCleanup');
          this.note.textContent = t('清理完成：永久删除 {0} 项。', result.purged);
        } catch (reason) {
          this.note.textContent = reason instanceof Error ? reason.message : String(reason);
        } finally {
          cleanup.disabled = false;
          await this.render(sequence);
        }
      })();

    const emptyAll = el('button', t('清空垃圾桶'), 'danger') as HTMLButtonElement;
    emptyAll.disabled = !items.length;
    emptyAll.onclick = () =>
      void (async () => {
        if (!items.length) return;
        if (
          !window.confirm(t('清空垃圾桶？将立即永久删除全部 {0} 项，内容与复习历史都会删除，无法恢复。', items.length))
        )
          return;
        emptyAll.disabled = true;
        cleanup.disabled = true;
        let done = 0;
        try {
          for (const item of items) {
            await this.change('trashPurge', { id: item.nodeId });
            done++;
          }
          this.note.textContent = t('已清空垃圾桶：永久删除 {0} 项。', done);
        } catch (reason) {
          this.note.textContent = t(
            '已删除 {0} 项后出错：{1}',
            done,
            reason instanceof Error ? reason.message : String(reason),
          );
        } finally {
          emptyAll.disabled = false;
          cleanup.disabled = false;
          await this.render(sequence);
        }
      })();
    heading.append(cleanup, emptyAll);
    this.list.append(heading);

    const cardsHost = el('div', '', 'trash-cards-host');
    const paintItems = () => {
      cardsHost.replaceChildren();
      if (!items.length) {
        cardsHost.append(el('div', t('垃圾桶是空的。删除的卡片会先放到这里，可以恢复或彻底删除。'), 'ui-empty-box'));
        return;
      }
      const q = this.query.trim().toLowerCase();
      const filtered = items.filter(item => {
        if (this.kindFilter !== 'all' && item.kind !== this.kindFilter) return false;
        if (!q) return true;
        return (
          (item.title || '').toLowerCase().includes(q) ||
          (item.content || '').toLowerCase().includes(q) ||
          (item.parentTitle || '').toLowerCase().includes(q)
        );
      });
      if (!filtered.length) {
        cardsHost.append(el('div', t('没有匹配的垃圾桶项目。'), 'ui-empty-box'));
        return;
      }
      for (const item of filtered) {
        const row = el('div', '', 'trash-item');
        const top = el('div', '', 'trash-item-top');
        const head = el('div', '', 'trash-item-head');
        const kindLabel =
          item.kind === 'folder'
            ? t('文件夹')
            : item.kind === 'cloze'
              ? t('检测卡')
              : item.kind === 'topic'
                ? t('主题')
                : t('提取');
        head.append(el('span', kindLabel, 'trash-kind trash-kind-' + item.kind));
        head.append(el('span', item.title || t('（无标题）'), 'trash-item-title'));

        const actions = el('div', '', 'trash-item-actions');
        const full = el('pre', '', 'trash-item-full');
        full.hidden = true;
        const view = el('button', t('查看')) as HTMLButtonElement;
        view.onclick = () => {
          const text = [
            (item.content || '').trim(),
            (item.answer || '').trim() ? t('\n\n—— 答案 ——\n{0}', (item.answer || '').trim()) : '',
          ].join('');
          full.textContent = text || t('（这张卡片没有正文）');
          full.hidden = !full.hidden;
          view.textContent = full.hidden ? t('查看') : t('收起');
        };
        const restore = el('button', t('恢复'), 'primary') as HTMLButtonElement;
        restore.onclick = () =>
          void (async () => {
            restore.disabled = true;
            try {
              const restored = await this.change('trashRestore', { id: item.nodeId });
              this.note.textContent = t('已恢复「{0}」。', item.title);
              this.onRestore(item.nodeId, restored.parentId);
            } catch (reason) {
              this.note.textContent = reason instanceof Error ? reason.message : String(reason);
            } finally {
              await this.render(sequence);
            }
          })();
        const purge = el('button', t('彻底删除'), 'danger') as HTMLButtonElement;
        purge.onclick = () =>
          void (async () => {
            if (!window.confirm(t('彻底删除「{0}」？内容与复习记录都会被删除，无法恢复。', item.title))) return;
            purge.disabled = true;
            try {
              await this.change('trashPurge', { id: item.nodeId });
              this.note.textContent = t('已彻底删除「{0}」。', item.title);
            } catch (reason) {
              this.note.textContent = reason instanceof Error ? reason.message : String(reason);
            } finally {
              await this.render(sequence);
            }
          })();
        actions.append(view);
        const batchRootId = item.batchRootId;
        const batchStamp = item.batchStamp;
        if (batchRootId && typeof batchStamp === 'number') {
          const batchRestore = el('button', t('恢复本批'), 'primary') as HTMLButtonElement;
          batchRestore.onclick = () =>
            void (async () => {
              batchRestore.disabled = true;
              try {
                const restored = await this.change('trashRestore', { id: batchRootId, batchStamp });
                this.note.textContent = t('已恢复「{0}」。', restored.title || item.title);
                this.onRestore(batchRootId, restored.parentId);
              } catch (reason) {
                this.note.textContent = reason instanceof Error ? reason.message : String(reason);
              } finally {
                await this.render(sequence);
              }
            })();
          actions.append(batchRestore);
        }
        actions.append(restore, purge);
        top.append(head, actions);
        row.append(top);

        const metaParts = [
          Number(item.childCount) > 0 ? t('含 {0} 项', item.childCount) : '',
          t('原位置：{0}', item.parentTitle || t('未归类')),
          new Date(Number(item.deletedAt)).toLocaleString(getLocale()),
        ].filter(Boolean);
        row.append(el('div', metaParts.join(' · '), 'trash-item-meta'));

        const preview = (item.content || '').trim().slice(0, 160);
        if (preview) row.append(el('p', preview, 'trash-item-preview'));
        row.append(full);
        cardsHost.append(row);
      }
    };

    if (items.length) {
      const toolbar = el('div', '', 'trash-toolbar');
      const search = document.createElement('input');
      search.type = 'search';
      search.className = 'ui-search-input';
      search.placeholder = t('搜索标题、正文或原位置…');
      search.value = this.query;
      search.oninput = () => {
        this.query = search.value;
        paintItems();
      };
      const chips = el('div', '', 'trash-filter-chips');
      const kinds: Array<[string, string]> = [
        ['all', t('全部')],
        ['topic', t('主题')],
        ['material', t('提取')],
        ['cloze', t('检测卡')],
        ['folder', t('文件夹')],
      ];
      for (const [value, label] of kinds) {
        const chip = el(
          'button',
          label,
          'ui-chip' + (this.kindFilter === value ? ' is-active' : ''),
        ) as HTMLButtonElement;
        chip.type = 'button';
        chip.onclick = () => {
          this.kindFilter = value;
          for (const btn of chips.querySelectorAll('button')) btn.classList.remove('is-active');
          chip.classList.add('is-active');
          paintItems();
        };
        chips.append(chip);
      }
      toolbar.append(search, chips);
      this.list.append(toolbar);
    }

    this.list.append(cardsHost);
    paintItems();
    if (!this.note.textContent)
      this.note.textContent = t('自动清理：超过保留天数后永久删除（保留天数在 设置 → 数据 → 备份 → 回收站 里调整）。');
  }
}
