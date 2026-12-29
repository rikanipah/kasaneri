/** 整库接收期间观察同一资料库的跨连接写入，避免用下载开始前的版本覆盖新修改。 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function localWriteGuard(dir: string) {
  const main = new DatabaseSync(join(dir, 'library.sqlite'), { readOnly: true, timeout: 3000 });
  const histPath = join(dir, 'history.sqlite');
  const hist = existsSync(histPath) ? new DatabaseSync(histPath, { readOnly: true, timeout: 3000 }) : undefined;
  const version = (db: DatabaseSync) =>
    Number((db.prepare('PRAGMA main.data_version').get() as { data_version?: number } | undefined)?.data_version);
  const revision = () => {
    try {
      const row = main.prepare('SELECT revision FROM main.archive_revision WHERE id=1').get() as
        | { revision?: unknown }
        | undefined;
      return typeof row?.revision === 'string' ? row.revision : null;
    } catch {
      return null;
    }
  };
  const baseline = [revision(), version(main), hist ? version(hist) : null].join(':');
  return {
    changed: () => [revision(), version(main), hist ? version(hist) : null].join(':') !== baseline,
    close: () => {
      hist?.close();
      main.close();
    },
  };
}
