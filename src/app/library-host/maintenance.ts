/** 主库在切换或关库时停止轮询，等待尚未落盘的存档完成。 */
import type { TrashActions } from '../../data/contracts';
import { readLibraryRegistry } from '../libraries';
import { backupLocations } from '../backup-extras';
import { watchArchives } from '../archives';

export function monitorMain(
  stateDir: string,
  dataDir: string,
  library: string,
  trash: string,
  log: (label: string, error: unknown) => void,
) {
  const registry = readLibraryRegistry(stateDir);
  const entry = registry.libraries.find(item => item.id === registry.activeId);
  return watchArchives(library, log, entry && backupLocations(entry, stateDir, dataDir, trash));
}

export function startTrashCleanup(
  call: <T>(action: string, payload?: unknown) => Promise<T>,
  notify: (action: string) => void,
) {
  const cleanup = () => {
    void call<TrashActions['trashCleanup']['output']>('trashCleanup')
      .then(result => {
        if (result.purged > 0) notify('trashCleanup');
      })
      .catch(() => {});
  };
  cleanup();
  setInterval(cleanup, 6 * 3600 * 1000);
}
