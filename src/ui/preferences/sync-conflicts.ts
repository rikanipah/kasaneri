/** 显示内容及排程冲突，提交单项或批量选择。 */
import { t } from '../../core/i18n';
import type { SyncConflictItem, SyncStructureResolutionInput } from '../../core/model';

export type { ConflictGroup } from './sync-conflicts-helpers';
import {
  pendingReason,
  renderStructureCompare,
  type ConflictGroup,
  type ConflictHandlers,
  type Result,
} from './sync-conflicts-helpers';
export function showSyncConflicts(groups: ConflictGroup[], startIndex: number, handlers: ConflictHandlers): void {
  const queue = groups.slice();
  let index = Math.max(0, Math.min(startIndex, queue.length - 1));
  let busy = false;
  const dialog = document.createElement('dialog');
  dialog.className = 'browser-conflict-dialog';
  dialog.setAttribute('aria-label', t('冲突文件'));
  const header = document.createElement('header');
  const heading = document.createElement('h2');
  const counter = document.createElement('span');
  counter.className = 'browser-conflict-count';
  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = t('关闭');
  close.onclick = () => dialog.close();
  header.append(heading, counter, close);
  const body = document.createElement('div');
  body.className = 'browser-conflict-body';
  const footer = document.createElement('div');
  footer.className = 'sync-topbar';
  const discard = document.createElement('button');
  discard.type = 'button';
  discard.textContent = t('删除卡片');
  discard.className = 'danger';
  const hint = document.createElement('span');
  hint.className = 'browser-conflict-hint';
  hint.textContent = t('右键也能删除；处理完一张会自动跳到下一张');
  footer.append(discard, hint);
  const status = document.createElement('p');
  status.className = 'browser-conflict-status';
  status.setAttribute('role', 'status');

  const menu = document.createElement('div');
  menu.className = 'browser-conflict-menu';
  menu.hidden = true;
  const menuItem = document.createElement('button');
  menuItem.type = 'button';
  menuItem.textContent = t('删除卡片');
  menu.append(menuItem);
  dialog.append(header, body, footer, status, menu);

  dialog.addEventListener('contextmenu', event => {
    event.preventDefault();
    if (busy || mismatched() || !queue.length || current().items.some(item => item.kind === 'structure')) return;
    const bounds = dialog.getBoundingClientRect();
    menu.style.left = Math.max(4, event.clientX - bounds.left) + 'px';
    menu.style.top = Math.max(4, event.clientY - bounds.top) + 'px';
    menu.hidden = false;
  });
  dialog.addEventListener('click', event => {
    if (!menu.contains(event.target as Node)) menu.hidden = true;
  });

  const current = () => queue[index];
  const mismatched = () => current()?.items.some(item => item.kind === 'schedule' && item.sourceMismatch);
  const updateDiscard = () => {
    discard.disabled = menuItem.disabled = busy || !current() || !!mismatched();
    hint.hidden = !!mismatched();
  };

  const advance = async () => {
    const nodeId = current()?.nodeId;
    await handlers.refresh();
    const fresh = await handlers.reload();
    const still = nodeId ? fresh.find(group => group.nodeId === nodeId) : undefined;
    if (still && nodeId) {
      queue[index] = still;
      render();
      return;
    }
    if (nodeId) {
      const at = queue.findIndex(group => group.nodeId === nodeId);
      if (at >= 0) queue.splice(at, 1);
    }
    if (!queue.length) {
      render();
      return;
    }
    if (index >= queue.length) index = queue.length - 1;
    render();
  };

  const run = async (work: () => Promise<Result>, done: (result: Result) => string, contentChoice = false) => {
    if (busy || !current()) return;
    busy = true;
    menu.hidden = true;
    const buttons = [...body.querySelectorAll('button')];
    buttons.forEach(button => (button.disabled = true));
    updateDiscard();
    status.textContent = t('正在处理…');
    try {
      const result = await work();
      if (result.status === 'applied' || result.status === 'current' || result.status === 'empty') {
        const nodeId = current().nodeId;
        const message = done(result);
        status.textContent = message;
        await advance();
        if (queue.length) {
          status.textContent =
            current().nodeId === nodeId ? t('{0} 这张卡还有冲突待处理。', message) : t('{0} 已跳到下一张。', message);
        }
      } else if (result.status === 'conflict') {
        status.textContent = t('还有别的冲突没处理完，请继续选择。');
      } else {
        status.textContent = pendingReason(result.reason);
        if (contentChoice && result.status === 'pending') {
          const message = t('已保存选择，卡片仍待写回。') + pendingReason(result.reason);
          await advance();
          status.textContent = message;
          return;
        }
        buttons.forEach(button => (button.disabled = false));
      }
    } catch (error) {
      if (current()?.items.some(item => item.kind === 'content')) await advance().catch(() => {});
      status.textContent = error instanceof Error ? error.message : String(error);
      buttons.forEach(button => (button.disabled = false));
    } finally {
      busy = false;
      updateDiscard();
    }
  };

  const doDiscard = () => {
    if (mismatched()) return;
    return run(
      () => {
        const group = current();
        const content = group.items.find(item => item.kind === 'content');
        return handlers.discard(
          group.nodeId,
          content?.versions.map(v => v.id),
        );
      },
      result => (result.status === 'applied' ? t('已删除卡片') : t('已处理。')),
    );
  };
  discard.onclick = () => void doDiscard();
  menuItem.onclick = () => {
    menu.hidden = true;
    void doDiscard();
  };

  function render() {
    updateDiscard();
    menu.hidden = true;
    if (!queue.length) {
      heading.textContent = t('冲突文件');
      counter.textContent = '';
      body.replaceChildren();
      const done = document.createElement('p');
      done.textContent = t('所有冲突都处理完了。');
      body.append(done);
      footer.hidden = true;
      status.textContent = t('窗口会自动关闭。');
      setTimeout(() => {
        if (dialog.open) dialog.close();
      }, 1200);
      return;
    }
    const group = current();
    const hasStructure = group.items.some(item => item.kind === 'structure');
    dialog.classList.toggle('has-structure-compare', hasStructure);
    footer.hidden = hasStructure;
    heading.textContent = t('冲突文件 · {0}', group.title);
    counter.textContent = t('第 {0} / {1} 张', index + 1, queue.length);
    body.replaceChildren();
    for (const item of group.items) {
      const section = document.createElement('section');
      const summary = document.createElement('h3');
      const controls = document.createElement('div');
      controls.className = 'sync-topbar';
      const note = document.createElement('p');
      note.setAttribute('role', 'status');
      const addChoice = (label: string, choose: () => Promise<Result>) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = label;
        button.onclick = () => void run(choose, () => t('已应用所选版本。'), item.kind === 'content');
        controls.append(button);
      };
      if (item.kind === 'schedule') {
        summary.textContent = t('排程冲突{0}', item.peer ? ' · ' + item.peer : '');
        section.append(summary);
        const detail = document.createElement('details');
        const label = document.createElement('summary');
        label.textContent = t('双方排程记录');
        const record = document.createElement('pre');
        record.className = 'sync-conflict-detail';
        record.textContent = JSON.stringify(
          { 文件: item.file, 记录: item.detail ?? null, 选择分歧: item.dispute ?? undefined },
          (key, value) => {
            if (
              typeof value === 'string' &&
              ['beforeState', 'afterState', 'incomingState', 'localState', 'details'].includes(key)
            ) {
              try {
                return JSON.parse(value);
              } catch {
                return value;
              }
            }
            return value;
          },
          2,
        );
        detail.append(label, record);
        section.append(detail);
        if (item.sourceMismatch) note.textContent = t('排程文件与数据库记录不一致，已停用此处的选择和删除。');
        else if (item.selectable) {
          for (const [choice, label] of [
            ['local', t('本机排程')],
            ['incoming', t('对端排程')],
          ] as const) {
            addChoice((item.dispute ? t('再次选用') : t('用')) + label, async () => {
              await window.reading.syncResolveConflict(item.file, choice);
              return { status: 'applied' };
            });
          }
        } else note.textContent = t('记录缺少可应用的双方操作。');
      } else if (item.kind === 'structure') {
        summary.textContent = t('结构冲突');
        section.append(summary);
        const explanation = document.createElement('p');
        explanation.textContent =
          item.reason === 'restore'
            ? t('本机已彻底删除这张卡片。可以保留删除，或用对端版本重建卡片。')
            : item.reason === 'children'
              ? t('父卡有尚未处理的子卡，删除暂缓。')
              : item.reason === 'cycle'
                ? t('会形成层级环，已跳过')
                : t('两端结构不一致（类型或位置对不上）');
        section.append(explanation, renderStructureCompare(item, !mismatched()));
        const resolve = (choice: SyncStructureResolutionInput['choice']) =>
          handlers.resolveStructure({
            nodeId: item.nodeId,
            headId: item.headId,
            childIds: item.reason === 'children' ? item.ids : [],
            choice,
          });
        if (item.reason === 'restore') {
          addChoice(t('保留删除'), () => resolve('keep-deleted'));
          addChoice(t('重建卡片'), () => resolve('recreate'));
        } else if (item.canKeepLocal) {
          addChoice(t('保留本机结构'), () => resolve('local'));
          if (item.reason === 'children' && !mismatched()) {
            const remove = document.createElement('button');
            remove.type = 'button';
            remove.className = 'danger';
            remove.textContent = t('仅删除父卡并保留子卡');
            const confirmation = document.createElement('div');
            confirmation.className = 'sync-topbar';
            confirmation.hidden = true;
            const description = document.createElement('span');
            description.textContent = t('子卡将移到上一级，父卡会进入垃圾桶。');
            const cancel = document.createElement('button');
            cancel.type = 'button';
            cancel.textContent = t('取消');
            const confirm = document.createElement('button');
            confirm.type = 'button';
            confirm.className = 'danger';
            confirm.textContent = t('确认删除父卡');
            remove.onclick = () => {
              confirmation.hidden = false;
              confirm.focus();
            };
            cancel.onclick = () => {
              confirmation.hidden = true;
              remove.focus();
            };
            confirm.onclick = () =>
              void run(
                () => resolve('incoming'),
                () => t('已删除父卡并保留子卡。'),
              );
            confirmation.append(description, cancel, confirm);
            controls.append(remove, confirmation);
          }
        }
      } else {
        summary.textContent = t('卡片内容冲突');
        section.append(summary);
        item.versions.forEach((version, versionIndex) => {
          const labelText = version.id === item.localVersionId ? t('本机版本') : t('版本 {0}', versionIndex + 1);
          const detail = document.createElement('details');
          detail.open = true;
          const label = document.createElement('summary');
          label.textContent = labelText;
          const record = document.createElement('pre');
          record.className = 'sync-conflict-detail';
          const value = version.value;
          record.textContent = value
            ? [
                value.title,
                t('上级 {0}', value.parentId || t('顶层')),
                t('待办树位置 {0}', value.position),
                value.priority === null ? '' : t('优先度 {0}', value.priority),
                value.content,
                value.answer ? t('答案\n{0}', value.answer) : '',
              ]
                .filter(Boolean)
                .join('\n\n')
            : t('该版本删除卡片');
          detail.append(label, record);
          section.append(detail);
          if (!value && mismatched()) return;
          addChoice(t('用{0}', labelText), () =>
            handlers.chooseContent(item as Extract<SyncConflictItem, { kind: 'content' }>, version.id),
          );
        });
      }
      section.append(controls, note);
      body.append(section);
    }
  }

  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  render();
  dialog.showModal();
}
