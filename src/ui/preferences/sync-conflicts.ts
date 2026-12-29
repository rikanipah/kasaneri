/** 显示内容、结构及排程冲突，默认全屏并提供左右对比与统一窗口控制。 */
import { t } from '../../core/i18n';
import type { SyncStructureResolutionInput } from '../../core/model';
import { setIcon } from '../primitives';

export type { ConflictGroup } from './sync-conflicts-helpers';
import {
  pendingReason,
  renderStructureCompare,
  type ConflictGroup,
  type ConflictHandlers,
  type Result,
} from './sync-conflicts-helpers';
import { renderContentCompare, renderScheduleCompare, scheduleCategory } from './sync-conflicts-compare';

export function showSyncConflicts(groups: ConflictGroup[], startIndex: number, handlers: ConflictHandlers): void {
  let queue = groups.slice();
  let index = Math.max(0, Math.min(startIndex, queue.length - 1));
  let busy = false;

  const dialog = document.createElement('dialog');
  dialog.className = 'browser-conflict-dialog has-structure-compare expanded';
  dialog.setAttribute('aria-label', t('冲突文件'));

  const header = document.createElement('header');
  const heading = document.createElement('h2');
  const counter = document.createElement('span');
  counter.className = 'browser-conflict-count';

  const winButtons = document.createElement('div');
  winButtons.className = 'conflict-window-buttons';
  const makeWinBtn = (
    iconName: 'minus' | 'maximize-2' | 'x',
    label: string,
    cls: string,
    onClick: () => void,
  ): HTMLButtonElement => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = cls;
    btn.title = label;
    btn.setAttribute('aria-label', label);
    setIcon(btn, iconName);
    btn.onclick = onClick;
    return btn;
  };
  const winAction = (window.reading as { windowAction?: (act: 'minimize' | 'maximize' | 'close') => void } | undefined)
    ?.windowAction;
  winButtons.append(
    makeWinBtn('minus', t('最小化'), 'dialog-minimize', () => winAction?.('minimize')),
    makeWinBtn('maximize-2', t('最大化或还原'), 'dialog-maximize', () => dialog.classList.toggle('expanded')),
    makeWinBtn('x', t('关闭'), 'dialog-close', () => dialog.close()),
  );
  header.append(heading, counter, winButtons);

  const body = document.createElement('div');
  body.className = 'browser-conflict-body';
  const status = document.createElement('p');
  status.className = 'browser-conflict-status';
  status.setAttribute('role', 'status');
  dialog.append(header, body, status);

  const current = () => queue[index];
  const mismatched = () => current()?.items.some(item => item.kind === 'schedule' && item.sourceMismatch);

  const advance = async () => {
    const nodeId = current()?.nodeId;
    await handlers.refresh();
    const fresh = await handlers.reload();
    // 重载期间其他卡片也可能新增或解决冲突。优先保留当前卡，否则沿用原位置。
    const still = fresh.findIndex(group => group.nodeId === nodeId);
    queue = fresh.slice();
    index = still >= 0 ? still : Math.max(0, Math.min(index, queue.length - 1));
    render();
  };

  const run = async (work: () => Promise<Result>, done: (result: Result) => string, contentChoice = false) => {
    if (busy || !current()) return;
    busy = true;
    const buttons = [...body.querySelectorAll('button')];
    buttons.forEach(button => (button.disabled = true));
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
        await advance();
        if (queue.length) status.textContent = t('还有别的冲突没处理完，请继续选择。');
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
    }
  };

  function render() {
    if (!queue.length) {
      heading.textContent = t('冲突文件');
      counter.textContent = '';
      body.replaceChildren();
      const done = document.createElement('p');
      done.textContent = t('所有冲突都处理完了。');
      body.append(done);
      status.textContent = t('窗口会自动关闭。');
      setTimeout(() => {
        if (dialog.open) dialog.close();
      }, 1200);
      return;
    }
    const group = current();
    heading.textContent = t('冲突文件 · {0}', group.title);
    counter.textContent = t('第 {0} / {1} 张', index + 1, queue.length);
    body.replaceChildren();

    for (const item of group.items) {
      const section = document.createElement('section');
      const summary = document.createElement('h3');
      const note = document.createElement('p');
      note.setAttribute('role', 'status');

      const makeActionButton = (label: string, choose: () => Promise<Result>, cls = '') => {
        const button = document.createElement('button');
        button.type = 'button';
        if (cls) button.className = cls;
        button.textContent = label;
        button.onclick = () => void run(choose, () => t('已应用所选版本。'), item.kind === 'content');
        return button;
      };

      if (item.kind === 'schedule') {
        const cat = scheduleCategory(item);
        const catLabel = cat === 'todo' ? t('待办排程冲突') : t('复习排程冲突');
        summary.textContent = item.peer ? `${catLabel} · ${item.peer}` : catLabel;
        section.append(summary);
        const makeButton = (choice: 'local' | 'incoming', text: string) => {
          const button = document.createElement('button');
          button.type = 'button';
          button.textContent = (item.dispute ? t('再次选用') : t('用')) + text;
          button.onclick = () =>
            void run(
              async () => {
                await window.reading.syncResolveConflict(item.file, choice);
                return { status: 'applied' };
              },
              () => t('已应用所选版本。'),
              false,
            );
          return button;
        };
        const buttons =
          !item.sourceMismatch && item.selectable
            ? {
                local: makeButton('local', t('本机排程')),
                incoming: makeButton('incoming', t('对端排程')),
              }
            : {};
        section.append(renderScheduleCompare(item, buttons));
        if (item.sourceMismatch) note.textContent = t('排程文件与数据库记录不一致，已停用此处的选择和删除。');
        else if (!item.selectable) note.textContent = t('记录缺少可应用的双方操作。');
      } else if (item.kind === 'structure') {
        summary.textContent = t('结构冲突');
        const explanation = document.createElement('p');
        explanation.className = 'sync-structure-summary';
        explanation.textContent =
          item.reason === 'restore'
            ? t('本机已彻底删除这张卡片。可以保留删除，或用对端版本重建卡片。')
            : item.reason === 'children'
              ? t('父卡有尚未处理的子卡，删除暂缓。')
              : item.reason === 'cycle'
                ? t('会形成层级环，已跳过')
                : t('两端结构不一致（类型或位置对不上）');

        const resolve = (choice: SyncStructureResolutionInput['choice']) =>
          handlers.resolveStructure({
            nodeId: item.nodeId,
            headId: item.headId,
            childIds: item.reason === 'children' ? item.ids : [],
            choice,
          });

        const localActions: HTMLElement[] = [];
        const incomingActions: HTMLElement[] = [];
        if (item.reason === 'restore') {
          localActions.push(makeActionButton(t('保留删除'), () => resolve('keep-deleted')));
          incomingActions.push(makeActionButton(t('重建卡片'), () => resolve('recreate')));
        } else if (item.canKeepLocal) {
          localActions.push(makeActionButton(t('保留本机结构'), () => resolve('local')));
          if (item.reason === 'children' && !mismatched()) {
            const makeConfirmPair = (
              triggerLabel: string,
              descText: string,
              confirmLabel: string,
              choice: 'incoming' | 'delete-subtree',
              doneText: string,
            ) => {
              const trigger = document.createElement('button');
              trigger.type = 'button';
              trigger.className = 'danger';
              trigger.textContent = triggerLabel;
              const box = document.createElement('div');
              box.className = 'sync-inline-confirm';
              box.hidden = true;
              const desc = document.createElement('span');
              desc.textContent = descText;
              const cancel = document.createElement('button');
              cancel.type = 'button';
              cancel.textContent = t('取消');
              const confirm = document.createElement('button');
              confirm.type = 'button';
              confirm.className = 'danger';
              confirm.textContent = confirmLabel;
              confirm.onclick = () =>
                void run(
                  () => resolve(choice),
                  () => doneText,
                );
              box.append(desc, cancel, confirm);
              return { trigger, box, cancel, confirm };
            };

            const promotePair = makeConfirmPair(
              t('仅删除父卡并保留子卡'),
              t('子卡将移到上一级，父卡会进入垃圾桶。'),
              t('确认删除父卡'),
              'incoming',
              t('已删除父卡并保留子卡。'),
            );
            const subtreePair = makeConfirmPair(
              t('连同子卡一起删除'),
              t('父卡与所有子卡将一并移入垃圾桶。'),
              t('确认连同删除'),
              'delete-subtree',
              t('已连同子卡一并删除。'),
            );
            const resetPairs = () => {
              promotePair.box.hidden = true;
              subtreePair.box.hidden = true;
              promotePair.trigger.hidden = false;
              subtreePair.trigger.hidden = false;
            };
            promotePair.trigger.onclick = () => {
              resetPairs();
              promotePair.trigger.hidden = true;
              subtreePair.trigger.hidden = true;
              promotePair.box.hidden = false;
              promotePair.confirm.focus();
            };
            subtreePair.trigger.onclick = () => {
              resetPairs();
              promotePair.trigger.hidden = true;
              subtreePair.trigger.hidden = true;
              subtreePair.box.hidden = false;
              subtreePair.confirm.focus();
            };
            promotePair.cancel.onclick = () => {
              resetPairs();
              promotePair.trigger.focus();
            };
            subtreePair.cancel.onclick = () => {
              resetPairs();
              subtreePair.trigger.focus();
            };
            incomingActions.push(promotePair.trigger, subtreePair.trigger, promotePair.box, subtreePair.box);
          }
        }
        section.append(
          summary,
          explanation,
          renderStructureCompare(item, !mismatched(), { local: localActions, incoming: incomingActions }),
        );
      } else {
        summary.textContent = t('卡片内容冲突');
        const local = item.versions.find(v => v.id === item.localVersionId);
        const candidates = item.versions.filter(v => v !== local);
        const chooser = document.createElement('div');
        chooser.className = 'sync-version-list';
        const showList = () => {
          section.replaceChildren(summary, chooser);
          status.textContent = '';
        };
        // 预览只渲染一对，提交仍校验打开时的完整头集合，不能丢失未选中的分支。
        const preview = (selected: (typeof candidates)[number], baseline = local) => {
          if (!baseline || busy) return;
          const back = document.createElement('button');
          back.type = 'button';
          back.textContent = t('返回版本列表');
          back.onclick = () => {
            if (!busy) showList();
          };
          const pair = { ...item, versions: [baseline, selected] };
          const compare = renderContentCompare(pair, Boolean(mismatched()), (label, versionId) => {
            const text = local ? (versionId === local.id ? t('保留原本内容') : t('采用此版本')) : t('用{0}', label);
            return makeActionButton(text, () => handlers.chooseContent(item, versionId));
          });
          section.replaceChildren(back, compare);
        };
        // 新设备可能尚未物化任一分支，不将候选冒充本机版本。
        const base = local ?? candidates[0];
        for (const [i, version] of candidates.entries()) {
          if (version === base) continue;
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'sync-version-option';
          const origin = version.originDeviceName || t('版本 {0}', i + 1);
          const when = version.createdAt ? new Date(version.createdAt).toLocaleString() : '—';
          button.textContent = `${origin} · ${when} · ${version.value?.title || t('该版本删除卡片')}`;
          button.onclick = () => preview(version, base);
          chooser.append(button);
        }
        showList();
      }
      if (note.textContent) section.append(note);
      body.append(section);
    }
  }

  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  render();
  dialog.showModal();
}
