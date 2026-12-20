/** 仅按请求只读统计存活卡片和登记附件，不初始化资料库或触发升级。 */
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function libraryInventory(libraryDir: string) {
  const db = new DatabaseSync(join(libraryDir, 'library.sqlite'), { readOnly: true, timeout: 1500 });
  try {
    const row = db
      .prepare(`SELECT
     (SELECT count(*) FROM nodes WHERE deleted_at IS NULL AND kind != 'folder') AS cards,
     (SELECT count(*) FROM assets) AS assets`)
      .get()!;
    return { cards: Number(row.cards), assets: Number(row.assets) };
  } finally {
    db.close();
  }
}
