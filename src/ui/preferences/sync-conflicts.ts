/** 显示内容及排程冲突，提交单项或批量选择。 */
import { t } from '../../core/i18n';
import type {
  SyncConflictItem,
  SyncStructureConflict,
  SyncStructureNodeRef,
  SyncStructureResolutionInput,
} from '../../core/model';
import { setIcon } from '../primitives';

export type ConflictGroup = { nodeId: string; title: string; items: SyncConflictItem[] };

type Result = { status: string; reason?: string };
type ConflictHandlers = {
  chooseContent: (item: Extract<SyncConflictItem, { kind: 'content' }>, selected: string) => Promise<Result>;
  discard: (nodeId: string) => Promise<Result>;
  resolveStructure: (input: SyncStructureResolutionInput) => Promise<Result>;

  reload: () => Promise<ConflictGroup[]>;
  refresh: () => Promise<void>;
};

const pendingReason = (reason?: string) =>
  reason === 'children'
    ? t('这张卡片还有子卡片，先处理子卡片，或用正常删除流程。')
    : reason === 'history'
      ? t('卡片版本还没收齐，再同步一次后再试。')
      : reason === 'editing'
        ? t('卡片正在编辑，请先保存并关闭编辑窗口。')
        : reason === 'attachment'
          ? t('缺附件，等对端把附件传完会自动写回')
          : reason === 'parent'
            ? t('上级卡片还没同步过来')
            : reason === 'source'
              ? t('来源卡片还没同步过来')
              : t('卡片还不能写回：{0}', reason || t('未知原因'));

type StructureTreeRow = {
  node: SyncStructureNodeRef;
  depth: number;
  ancestors: boolean[];
  last: boolean;
  conflict?: boolean;
  tag?: string;
};

function renderStructureTree(rows: readonly StructureTreeRow[]): HTMLElement {
  const tree = document.createElement('div');
  tree.className = 'sync-structure-tree';
  rows.forEach((item, index) => {
    const row = document.createElement('div');
    row.className = 'sync-structure-row' + (item.conflict ? ' is-conflict' : '');
    if (item.node.kind) row.dataset.kind = item.node.kind;
    row.style.paddingLeft = item.depth * 20 + 8 + 'px';
    if (item.depth) {
      item.ancestors.forEach((last, depth) => {
        if (last || depth === 0) return;
        const guide = document.createElement('span');
        guide.className = 'tree-rail';
        guide.style.left = (depth - 1) * 20 + 16 + 'px';
        row.append(guide);
      });
      const elbow = document.createElement('span');
      elbow.className = 'tree-elbow' + (item.last ? ' is-last' : '');
      elbow.style.left = (item.depth - 1) * 20 + 16 + 'px';
      row.append(elbow);
    }
    const next = rows[index + 1];
    if (next && next.depth > item.depth) {
      const stem = document.createElement('span');
      stem.className = 'sync-structure-stem';
      stem.style.left = item.depth * 20 + 16 + 'px';
      row.append(stem);
    }
    const badge = document.createElement('span');
    const kind = item.node.kind ?? 'topic';
    badge.className = 'tree-type tree-type-' + kind;
    if (kind === 'folder') setIcon(badge, 'folder');
    else badge.textContent = kind === 'cloze' ? 'L' : 'T';
    badge.setAttribute('aria-hidden', 'true');
    const title = document.createElement('span');
    title.className = 'sync-structure-title';
    title.textContent = item.node.title || item.node.id;
    row.append(badge, title);
    if (item.tag) {
      const tag = document.createElement('span');
      tag.className = 'sync-structure-tag';
      tag.textContent = item.tag;
      row.append(tag);
    }
    tree.append(row);
  });
  return tree;
}

function chainRows(ancestors: readonly SyncStructureNodeRef[]): StructureTreeRow[] {
  return ancestors.map((node, depth) => ({
    node,
    depth,
    ancestors: Array(depth).fill(true),
    last: true,
  }));
}

function renderStructureCompare(item: SyncStructureConflict): HTMLElement {
  const compare = document.createElement('div');
  compare.className = 'sync-structure-compare';

  const localPane = document.createElement('div');
  localPane.className = 'sync-structure-pane is-local';
  localPane.dataset.side = 'local';
  const localTitle = document.createElement('h4');
  localTitle.textContent = t('本机结构');
  const preview = item.preview;
  if (preview) {
    if (preview.local.node) {
      const rows: StructureTreeRow[] = chainRows(preview.local.ancestors);
      const baseDepth = preview.local.ancestors.length;
      rows.push({
        node: preview.local.node,
        depth: baseDepth,
        ancestors: Array(baseDepth).fill(true),
        last: true,
        conflict: true,
        tag: item.reason === 'children' ? t('待删除父卡') : t('本机卡片'),
      });
      preview.local.children.forEach((child, childIndex) => {
        rows.push({
          node: child,
          depth: baseDepth + 1,
          ancestors: Array(baseDepth + 1).fill(true),
          last: childIndex === preview.local.children.length - 1,
        });
      });
      localPane.append(localTitle, renderStructureTree(rows));
    } else {
      const empty = document.createElement('p');
      empty.className = 'sync-structure-note';
      empty.textContent = t('本机无此卡片');
      localPane.append(localTitle, empty);
    }
  } else {
    const rows: StructureTreeRow[] = [
      {
        node: { id: item.nodeId, title: item.title || item.nodeId },
        depth: 0,
        ancestors: [],
        last: true,
        conflict: true,
        tag: item.reason === 'children' ? t('待删除父卡') : t('本机卡片'),
      },
    ];
    const children = item.blockingCards ?? [];
    children.forEach((child, childIndex) => {
      rows.push({ node: child, depth: 1, ancestors: [true], last: childIndex === children.length - 1 });
    });
    localPane.append(localTitle, renderStructureTree(rows));
  }

  const incomingPane = document.createElement('div');
  incomingPane.className = 'sync-structure-pane is-incoming';
  incomingPane.dataset.side = 'incoming';
  const incomingTitle = document.createElement('h4');
  incomingTitle.textContent = t('对端结构变更');
  const incomingBlock = document.createElement('div');
  incomingBlock.className = 'sync-structure-block';
  incomingBlock.dataset.role = 'incoming-change';
  if (preview?.incoming.action === 'update' && preview.incoming.node) {
    const ancestors =
      preview.incoming.targetParentId === null
        ? [{ id: 'root', title: t('顶层'), kind: 'folder' as const }]
        : preview.incoming.targetAncestors;
    const rows: StructureTreeRow[] = chainRows(ancestors);
    rows.push({
      node: preview.incoming.node,
      depth: ancestors.length,
      ancestors: Array(ancestors.length).fill(true),
      last: true,
      conflict: true,
      tag: item.reason === 'cycle' ? t('层级成环') : t('对端目标位置'),
    });
    incomingBlock.append(renderStructureTree(rows));
  } else {
    const ancestors = preview?.local.ancestors ?? [];
    const rows: StructureTreeRow[] = chainRows(ancestors);
    const targetRef = preview?.local.node ?? { id: item.nodeId, title: item.title || item.nodeId };
    rows.push({
      node: targetRef,
      depth: ancestors.length,
      ancestors: Array(ancestors.length).fill(true),
      last: true,
      conflict: true,
      tag: t('对端已删除'),
    });
    const pendingNote = document.createElement('p');
    pendingNote.className = 'sync-structure-note';
    pendingNote.textContent = t('子卡处理尚未写回');
    incomingBlock.append(renderStructureTree(rows), pendingNote);
  }
  incomingPane.append(incomingTitle, incomingBlock);

  if (item.reason === 'children' && item.canKeepLocal && preview?.promotePreview?.destinations.length) {
    const promote = document.createElement('div');
    promote.className = 'sync-structure-preview';
    promote.dataset.role = 'promote-preview';
    const promoteTitle = document.createElement('div');
    promoteTitle.className = 'sync-structure-preview-title';
    promoteTitle.textContent = t('选择「仅删除父卡并保留子卡」后的预览');
    const rows: StructureTreeRow[] = [];
    for (const group of preview.promotePreview.destinations) {
      const destRef = group.target ?? { id: 'root', title: t('顶层'), kind: 'folder' as const };
      rows.push({ node: destRef, depth: 0, ancestors: [], last: true, tag: t('子卡移至此上级') });
      group.children.forEach((child, childIndex) => {
        rows.push({
          node: child,
          depth: 1,
          ancestors: [true],
          last: childIndex === group.children.length - 1,
        });
      });
    }
    const targetRef = preview.local.node ?? { id: item.nodeId, title: item.title || item.nodeId };
    rows.push({ node: targetRef, depth: 0, ancestors: [], last: true, conflict: true, tag: t('进入垃圾桶') });
    promote.append(promoteTitle, renderStructureTree(rows));
    incomingPane.append(promote);
  }

  compare.append(localPane, incomingPane);
  return compare;
}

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
    if (!queue.length || current().items.some(item => item.kind === 'structure')) return;
    const bounds = dialog.getBoundingClientRect();
    menu.style.left = Math.max(4, event.clientX - bounds.left) + 'px';
    menu.style.top = Math.max(4, event.clientY - bounds.top) + 'px';
    menu.hidden = false;
  });
  dialog.addEventListener('click', event => {
    if (!menu.contains(event.target as Node)) menu.hidden = true;
  });

  const current = () => queue[index];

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

  const run = async (work: () => Promise<Result>, done: (result: Result) => string) => {
    if (busy || !current()) return;
    busy = true;
    menu.hidden = true;
    const buttons = [...body.querySelectorAll('button')];
    buttons.forEach(button => (button.disabled = true));
    discard.disabled = true;
    status.textContent = t('正在处理…');
    try {
      const result = await work();
      if (result.status === 'applied' || result.status === 'current' || result.status === 'empty') {
        status.textContent = done(result);
        await advance();
        discard.disabled = false;
        if (queue.length) status.textContent = t('{0} 已跳到下一张。', done(result));
      } else if (result.status === 'conflict') {
        status.textContent = t('还有别的冲突没处理完，请继续选择。');
      } else {
        status.textContent = pendingReason(result.reason);
        buttons.forEach(button => (button.disabled = false));
        discard.disabled = false;
      }
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : String(error);
      buttons.forEach(button => (button.disabled = false));
      discard.disabled = false;
    } finally {
      busy = false;
    }
  };

  const doDiscard = () =>
    run(
      () => handlers.discard(current().nodeId),
      result => (result.status === 'applied' ? t('已删除卡片，冲突记录已清除。') : t('已处理。')),
    );
  discard.onclick = () => void doDiscard();
  menuItem.onclick = () => {
    menu.hidden = true;
    void doDiscard();
  };

  function render() {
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
        button.onclick = () =>
          void run(choose, result =>
            result.status === 'pending' ? t('已保存选择，卡片仍待写回。') : t('已应用所选版本。'),
          );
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
        if (item.selectable) {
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
        section.append(explanation, renderStructureCompare(item));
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
          if (item.reason === 'children') {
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
                value.parentId ? t('上级 {0}', value.parentId) : '',
                value.content,
                value.answer ? t('答案\n{0}', value.answer) : '',
              ]
                .filter(Boolean)
                .join('\n\n')
            : t('该版本删除卡片');
          detail.append(label, record);
          section.append(detail);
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
