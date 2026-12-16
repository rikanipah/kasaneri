/** 仅为即将移除的卡片排斥新编辑，并向仍持有这些卡的窗口收取保存回执。 */
import { randomUUID } from 'node:crypto';
import type { IpcMain, WebContents } from 'electron';
import { getLocale, t } from '../../core/i18n';

export type CardMoveLease = {
  assertValid: () => void;
  release: () => void;
};

type MoveEditors = Map<WebContents, string[]>;

export function createCardMoveSave(matchingEditors: (ids: ReadonlySet<string>) => MoveEditors, timeoutMs = 5000) {
  const active = new Set<string>();
  const waiting = new Map<string, (sender: WebContents, ok: unknown) => void>();
  const failure = () => {
    const sep = getLocale() === 'en' ? ' ' : '';
    return Error(t('保存') + sep + t('失败') + ' · ' + t('移除导出') + sep + t('已取消'));
  };

  function bind(ipc: IpcMain): void {
    ipc.on('reading:card-move-saved', (event, ticket: unknown, ok: unknown) => {
      if (typeof ticket === 'string') waiting.get(ticket)?.(event.sender, ok);
    });
  }

  async function acquire(owner: WebContents, cards: string[]): Promise<CardMoveLease> {
    const ids = new Set(cards);
    if (owner.isDestroyed() || cards.some(id => active.has(id))) throw failure();
    for (const id of ids) active.add(id);

    const token = randomUUID();
    let targets: MoveEditors = new Map();
    const watched = new Set<WebContents>([owner]);
    let staged = false;
    let released = false;
    let invalid = false;
    let failStage: (() => void) | undefined;
    const invalidate = () => {
      invalid = true;
      failStage?.();
    };

    function release() {
      if (released) return;
      released = true;
      for (const id of ids) active.delete(id);
      for (const wc of watched) {
        wc.off('destroyed', invalidate);
        wc.off('did-start-loading', invalidate);
        wc.off('render-process-gone', invalidate);
      }
      for (const wc of targets.keys()) {
        try {
          if (!wc.isDestroyed()) wc.send('reading:card-move-save', token, null);
        } catch {
          // 失效进程没有可释放的界面；主进程的保留仍须清除。
        }
      }
    }

    function assertValid() {
      if (released || invalid || [...watched].some(wc => wc.isDestroyed() || wc.isCrashed() || wc.isLoadingMainFrame()))
        throw failure();
      const current = matchingEditors(ids);
      for (const [wc, currentIds] of current) {
        const assigned = targets.get(wc);
        if (!assigned || currentIds.some(id => !assigned.includes(id))) throw failure();
      }
    }

    try {
      // 先保留 ID，再快照已打开／正在读取的编辑器；后到的新编辑入口不能加入。
      targets = matchingEditors(ids);
      for (const wc of targets.keys()) watched.add(wc);
      for (const wc of watched) {
        wc.once('destroyed', invalidate);
        wc.once('did-start-loading', invalidate);
        wc.once('render-process-gone', invalidate);
      }
      assertValid();
      if (targets.size) {
        await new Promise<void>((resolve, reject) => {
          const pending = new Set(targets.keys());
          const deadline = performance.now() + timeoutMs;
          const timer = setTimeout(() => finish(false), timeoutMs);
          let finished = false;
          function finish(ok: boolean) {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            waiting.delete(token);
            failStage = undefined;
            if (ok) resolve();
            else reject(failure());
          }
          failStage = () => finish(false);
          waiting.set(token, (sender, ok) => {
            if (!pending.delete(sender)) return;
            if (ok !== true || performance.now() >= deadline) finish(false);
            else if (!pending.size) finish(true);
          });
          try {
            for (const [wc, assigned] of targets) {
              if (finished) break;
              wc.send('reading:card-move-save', token, assigned);
            }
          } catch {
            finish(false);
          }
        });
      }
      assertValid();
      staged = true;
      return { assertValid, release };
    } finally {
      if (!staged) release();
    }
  }

  return { bind, acquire, has: (id: string) => active.has(id) };
}
