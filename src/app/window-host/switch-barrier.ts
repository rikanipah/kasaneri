/** 切库或恢复前固定窗口集合，收集保存回执；失败时解除冻结且不关闭原窗口。 */
import { randomUUID } from 'node:crypto';
import type { BrowserWindow, IpcMain, WebContents } from 'electron';
import { t } from '../../core/i18n';

type Phase = 'save' | 'verify';

export function createSwitchBarrier(
  windows: () => BrowserWindow[],
  mainWindow: () => BrowserWindow | undefined,
  closeOthers: () => void,
  timeoutMs = 10000,
) {
  let busy = false,
    sealed = false;
  let receive: ((sender: WebContents, ticket: unknown, phase: unknown, ok: unknown) => void) | undefined;
  function bind(ipc: IpcMain) {
    ipc.on('reading:switch-ready', (event, ticket, phase, ok) => receive?.(event.sender, ticket, phase, ok));
  }

  async function acquire(restoreOwner?: BrowserWindow, purpose?: 'backup') {
    const rejected = () => {
      if (purpose === 'backup') return Error(t('有窗口未完成保存，已停止备份。请检查草稿后重试。'));
      const reason = t('有窗口未完成保存，未切换资料库。请检查草稿后重试。');
      return Error(restoreOwner ? t('导入失败：{0}', reason) : reason);
    };
    if (busy) throw Error(t('资料库正在切换。'));
    const primary = mainWindow();
    const members = new Set(windows());
    if (
      !primary ||
      !members.has(primary) ||
      (restoreOwner && !members.has(restoreOwner)) ||
      [...members].some(win => win.isDestroyed())
    )
      throw rejected();
    const token = randomUUID();
    const targets = [...members].map(win => win.webContents);
    const restoreSender = restoreOwner?.webContents;
    let invalidated = false;
    let abortStage: (() => void) | undefined;
    const invalidate = () => {
      invalidated = true;
      abortStage?.();
    };
    const valid = () => {
      const current = windows();
      return (
        !invalidated &&
        mainWindow() === primary &&
        current.length === members.size &&
        current.every(win => members.has(win) && !win.isDestroyed()) &&
        targets.every(wc => !wc.isDestroyed() && !wc.isCrashed() && !wc.isLoadingMainFrame())
      );
    };
    const deadline = performance.now() + timeoutMs;
    const stage = (phase: Phase) =>
      new Promise<void>((resolve, reject) => {
        if (!valid() || performance.now() >= deadline) return reject(rejected());
        const waiting = new Set(targets);
        let ended = false;
        const timer = setTimeout(() => finish(false), Math.max(1, deadline - performance.now()));
        function finish(ok: boolean) {
          if (ended) return;
          ended = true;
          clearTimeout(timer);
          abortStage = undefined;
          receive = undefined;
          if (ok) resolve();
          else reject(rejected());
        }
        abortStage = () => finish(false);
        receive = (sender, ticket, step, ok) => {
          if (ticket !== token || phase !== step || !waiting.delete(sender)) return;
          if (ok !== true || performance.now() >= deadline) finish(false);
          else if (!waiting.size) finish(true);
        };
        try {
          for (const wc of targets) {
            if (restoreSender) wc.send('reading:switch-save', token, phase, wc === restoreSender);
            else wc.send('reading:switch-save', token, phase);
          }
        } catch {
          finish(false);
        }
      });
    // body.inert 不会拦截 document 上的快捷键；屏障期间也暂停原生按键派发。
    const block = (event: { preventDefault: () => void }) => event.preventDefault();
    const unlock = () => {
      for (const wc of targets) {
        wc.off('before-input-event', block);
        wc.off('destroyed', invalidate);
        wc.off('render-process-gone', invalidate);
        wc.off('did-start-loading', invalidate);
      }
      busy = false;
      sealed = false;
    };
    const cancel = () => {
      unlock();
      for (const wc of targets) {
        try {
          if (!wc.isDestroyed()) wc.send('reading:switch-save', token, 'cancel');
        } catch {
          /* 已退出的窗口无需恢复交互。 */
        }
      }
    };
    busy = true;
    try {
      for (const wc of targets) {
        wc.on('before-input-event', block);
        wc.once('destroyed', invalidate);
        wc.once('render-process-gone', invalidate);
        wc.once('did-start-loading', invalidate);
      }
      await stage('save');
      await stage('verify');
      if (!valid()) throw rejected();
      sealed = true;
    } catch (error) {
      cancel();
      throw error;
    }
    return { primary, unlock, cancel, valid, rejected };
  }

  async function prepare() {
    const { primary, unlock, cancel } = await acquire();
    let ended = false;
    return (committed: boolean) => {
      if (ended) return;
      ended = true;
      if (!committed) {
        cancel();
        return;
      }
      closeOthers();
      // 旧页面在切库响应返回和重载之间也不得访问新资料库。
      setTimeout(() => {
        if (primary.isDestroyed()) {
          unlock();
          return;
        }
        const wc = primary.webContents;
        const loaded = () => {
          wc.off('did-navigate', loaded);
          wc.off('destroyed', loaded);
          unlock();
        };
        wc.once('did-navigate', loaded);
        wc.once('destroyed', loaded);
        wc.reloadIgnoringCache();
      }, 30);
    };
  }

  async function prepareRestore(owner: BrowserWindow, purpose?: 'backup') {
    const lease = await acquire(owner, purpose);
    let cancelled = false;
    return {
      assertValid: () => {
        if (cancelled || !lease.valid()) throw lease.rejected();
      },
      cancel: () => {
        if (cancelled) return;
        cancelled = true;
        lease.cancel();
      },
    };
  }

  return { bind, prepare, prepareRestore, busy: () => busy, sealed: () => sealed };
}
