/** 同步请求 nonce 防重放存储：建表、过期清理与幂等写入。 */
import { DatabaseSync } from 'node:sqlite';

/** 惰性打开 nonce 表；同一实例内按容差周期清理过期记录后写入新 nonce，已存在时返回 false。 */
export function createNonceInserter(noncesPath: string, toleranceMs: number) {
  let database: DatabaseSync | undefined,
    nextCleanup = 0;
  const insert = (nonce: string, sentAt: number, now: number): boolean => {
    if (!database) {
      database = new DatabaseSync(noncesPath);
      database.exec(`CREATE TABLE IF NOT EXISTS sync_request_nonce(nonce TEXT PRIMARY KEY,expires_at INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS sync_request_expiry ON sync_request_nonce(expires_at)`);
    }
    if (now >= nextCleanup) {
      database.prepare('DELETE FROM sync_request_nonce WHERE expires_at<?').run(now);
      nextCleanup = now + toleranceMs;
    }
    const inserted = database
      .prepare('INSERT OR IGNORE INTO sync_request_nonce(nonce,expires_at) VALUES(?,?)')
      .run(nonce, sentAt + toleranceMs);
    return inserted.changes > 0;
  };
  return Object.assign(insert, {
    close: () => {
      database?.close();
      database = undefined;
      nextCleanup = 0;
    },
  });
}
