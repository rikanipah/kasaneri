/** 接受邀请只新建空库；已登记同一共享标识时必须显式确认，永不重写旧库设置。 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { getLocale, t } from '../../core/i18n';
import type { LibraryEntry } from '../../core/model';
import { DatabaseClient } from '../database-client';
import {
  checkedLibraryLocation,
  checkedLibraryPaths,
  createLibraryAtPath,
  readLibraryRegistry,
  setLibrarySyncEnabled,
} from '../libraries';

type Options = {
  workspace?: (entry: LibraryEntry) =>
    | (Pick<DatabaseClient, 'ready' | 'available' | 'close'> & {
        request<T = unknown>(action: string, payload?: unknown): Promise<T>;
      })
    | undefined;
  stateDir: string;
  dataDir: string | (() => string);
  baseDir: string;
  pick: () => Promise<string | undefined>;
  isBusy: () => boolean;
};

export function createSharingHost({ stateDir, dataDir: data, baseDir, pick, isBusy, workspace }: Options) {
  const dataDir = () => (typeof data === 'function' ? data() : data);
  const registry = () => readLibraryRegistry(stateDir);
  function check(id: string, sharedId: string) {
    const current = registry();
    if (isBusy() || !current.libraries.some(e => e.id === id && e.sharedId === sharedId && e.syncEnabled !== false))
      throw Error(t('共享状态已改变，请刷新。'));
    checkedLibraryLocation(dataDir(), current, id);
  }
  async function create(
    name: string,
    parent: string,
    sharedId: string,
    settings: { passphrase: string; port: number; deviceName: string },
  ) {
    if (isBusy()) throw Error(t('资料库正在切换。'));
    const { created, registry: next } = createLibraryAtPath(stateDir, dataDir(), name, parent, sharedId);
    const paths = checkedLibraryPaths(dataDir(), next, created.id);
    const worker = new Worker(join(baseDir, 'worker.cjs'), {
      workerData: { ...paths, contentSync: true, locale: getLocale() },
    });
    const client = new DatabaseClient(worker, () => {});
    try {
      await client.ready;
      await client.request('syncSaveSettings', {
        config: { enabled: true, startEnabled: true, port: settings.port, peers: [] },
        secret: { pass: Buffer.from(settings.passphrase, 'utf8').toString('base64') },
        name: settings.deviceName,
      });
    } finally {
      await client.close();
    }
    check(created.id, sharedId);
  }
  function open(entry: LibraryEntry, purpose?: 'conflicts') {
    const current = registry();
    const row = current.libraries.find(item => item.id === entry.id);
    if (
      !row ||
      row.id === current.activeId ||
      row.sharedId !== entry.sharedId ||
      (row.syncEnabled === false && purpose !== 'conflicts') ||
      row.path !== entry.path ||
      row.layout !== entry.layout
    )
      throw Error(t('共享状态已改变，请刷新。'));
    const paths = checkedLibraryLocation(dataDir(), current, row.id);
    if (!existsSync(join(paths.libraryDir, 'library.sqlite')))
      throw Error(t('所选文件夹中找不到 Kasaneri 资料库（library.sqlite）。'));
    return (
      workspace?.(entry) ??
      new DatabaseClient(
        new Worker(join(baseDir, 'worker.cjs'), {
          workerData: { ...paths, contentSync: true, locale: getLocale() },
        }),
        () => {},
      )
    );
  }
  function activate(entry: LibraryEntry, invite: () => void) {
    if (isBusy()) throw Error(t('资料库正在切换。'));
    const current = registry();
    const row = current.libraries.find(e => e.id === entry.id && e.sharedId === entry.sharedId);
    if (!row || row.syncEnabled !== false) throw Error(t('共享状态已改变，请刷新。'));
    checkedLibraryLocation(dataDir(), current, entry.id);
    // 先写入待确认的授权，阻止旧地址在开关打开的瞬间获得访问权。
    invite();
    setLibrarySyncEnabled(stateDir, entry.id, true);
  }
  return { registry, pick, create, check, activate, background: { open } };
}
