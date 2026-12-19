/** 单文件恢复复用整库恢复的跨窗保存屏障，仅广播已提交的变化。 */
import type { Material } from '../core/model';
import type { WebContents } from 'electron';
import { t } from '../core/i18n';
import type { MainRequestDeps } from './main-requests';

export async function restoreCardSnapshot(deps: MainRequestDeps, sender: WebContents, payload: unknown) {
  const { windows, worker, paths } = deps;
  const owner = windows.windowOf(sender);
  if (!owner || !windows.isWorkspaceWindow(owner)) throw Error(t('无效请求。'));
  const target = paths.libraryDir();
  const lease = await windows.prepareSnapshotRestore(owner);
  let result: { changed: boolean; card?: Material | null };
  try {
    lease.assertValid();
    if (paths.libraryDir() !== target || owner.isDestroyed() || sender.isDestroyed() || owner.webContents !== sender)
      throw Error(t('资料库正在切换。'));
    result = await worker.call<typeof result>('fileSnapshotRestore', payload);
  } finally {
    lease.cancel();
  }
  if (result.changed) {
    worker.notifyLocalChange('fileSnapshotRestore');
    if (result.card) worker.broadcastMain('reading:card-saved', result.card);
    worker.broadcastMain('reading:synced-content', true);
  }
  return { changed: result.changed };
}
