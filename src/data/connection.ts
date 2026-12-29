/** 管理资料库连接、附加数据库和事务。 */

import { existsSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { t } from '../core/i18n';
import { LIBRARY_SCHEMA_VERSION } from '../core/library-schema';
import { assertHistoryPair, inconsistentHistory } from './history-pair';
import { consumePendingLibrary } from './pending-library';

/**
 * 预编译语句缓存的容量上限。
 * 以前这个 Map 没有上限：动态拼出来的 SQL（时间戳、变长 IN）每条都留在里面，
 * 实测 3,400 次查询留下 3,800 个原生 StatementSync、RSS 涨 117 MB。
 */
const MAX_CACHED_STATEMENTS = 128;

/** SQLite 主错误码：数据库被占用、表被锁定、连接被降级为只读。 */
const TRANSIENT_ERROR_CODES = new Set([5, 6, 8]);

/**
 * 冷启动时多个连接同时初始化同一资料库，WAL 的 -shm/-wal 会被反复重建，
 * 后到的连接会被判定为只读。这类失败对同一连接不可恢复，必须重开连接再试。
 */
export function isTransientOpenError(error: unknown): boolean {
  const code = (error as { errcode?: unknown } | null)?.errcode;
  return typeof code === 'number' && TRANSIENT_ERROR_CODES.has(code);
}

/** 建库重试之间的同步等待，装配期没有异步上下文可用。 */
export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function hasContents(path: string): boolean {
  return Boolean(statSync(path, { throwIfNoEntry: false })?.size);
}

export class SqlCore {
  readonly db: DatabaseSync;
  private statements = new Map<string, StatementSync>();
  private savepointSeq = 0;
  private managedTransaction = false;
  private rollbackActions?: Array<() => void>;

  constructor(readonly dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    const library = join(dataDir, 'library.sqlite'),
      history = join(dataDir, 'history.sqlite');
    // 两次检查间另一连接可能完成建库。仅在两边状态矛盾时复查缺失的一侧。
    if (!hasContents(library) && hasContents(history) && !hasContents(library))
      throw Error(t('资料库完整性校验失败。'));
    // 所有建库路径共用此连接。先消耗首次建库标记，避免中断后留下可复用的资格。
    if (!existsSync(library)) consumePendingLibrary(dataDir);
    // 带未合并 -wal 的错配样本若直接以读写方式打开再关闭，SQLite 会在 close 时触发 checkpoint 改写原件。
    if (
      hasContents(library) &&
      hasContents(history) &&
      (hasContents(`${library}-wal`) || hasContents(`${history}-wal`)) &&
      inconsistentHistory(dataDir)
    ) {
      sleepSync(20);
      if (inconsistentHistory(dataDir))
        throw Error(t('资料库完整性校验失败，主库与算法历史库的版本不匹配，已阻止写入。'));
    }
    this.db = new DatabaseSync(library, { timeout: 10000 });
    try {
      // 必须先完成版本与主/历史配对校验，再执行会改写非 WAL 文件头的 PRAGMA journal_mode=WAL。
      this.db.exec('PRAGMA busy_timeout=10000;');
      if (!existsSync(history)) {
        const initialVersion = Number(this.db.prepare('PRAGMA user_version').get()?.user_version);
        if (initialVersion > LIBRARY_SCHEMA_VERSION) throw Error(t('这个资料库来自更新版本，请先更新程序。'));
        if (initialVersion >= 45 && !existsSync(history)) throw Error(t('快照缺少历史日志库文件。'));
      }
      this.db.prepare('ATTACH DATABASE ? AS hist').run(history);
      this.db.exec('BEGIN IMMEDIATE');
      const version = Number(this.db.prepare('PRAGMA user_version').get()?.user_version);
      if (version > LIBRARY_SCHEMA_VERSION) throw Error(t('这个资料库来自更新版本，请先更新程序。'));
      if (version >= 45) assertHistoryPair(this.db);
      this.db.exec('COMMIT');
      this.db.exec(
        'PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA cache_size=-131072; PRAGMA mmap_size=1073741824; PRAGMA temp_store=MEMORY;',
      );
      this.db.exec('PRAGMA hist.journal_mode=WAL; PRAGMA hist.synchronous=NORMAL; PRAGMA hist.cache_size=-32768;');
      this.db.exec(`ATTACH DATABASE '${join(dataDir, 'fts.sqlite').replaceAll("'", "''")}' AS fts`);
      this.db.exec('PRAGMA fts.journal_mode=WAL; PRAGMA fts.synchronous=NORMAL; PRAGMA fts.cache_size=-32768;');
    } catch (error) {
      if (this.db.isTransaction) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // 事务可能已由 SQLite 自动回滚，保留原始异常向上抛出
        }
      }
      this.db.close();
      throw error;
    }
  }

  query(sql: string): StatementSync {
    const cached = this.statements.get(sql);
    if (cached) {
      this.statements.delete(sql);
      this.statements.set(sql, cached);
      return cached;
    }
    const statement = this.db.prepare(sql);
    if (this.statements.size >= MAX_CACHED_STATEMENTS) {
      const oldest = this.statements.keys().next().value;
      if (oldest !== undefined) this.statements.delete(oldest);
    }
    this.statements.set(sql, statement);
    return statement;
  }

  // 只在需要回收外部资源时分配。嵌套提交保留登记，直到最外层事务提交。
  onRollback(cleanup: () => void): void {
    if (!this.managedTransaction || !this.db.isTransaction) throw Error(t('资料库完整性校验失败。'));
    (this.rollbackActions ??= []).push(cleanup);
  }

  transaction<T>(fn: () => T): T {
    const nested = this.db.isTransaction;
    const sp = nested ? `sp_${++this.savepointSeq}` : '';
    this.db.exec(nested ? `SAVEPOINT ${sp}` : 'BEGIN IMMEDIATE');
    const mark = this.rollbackActions?.length ?? 0;
    if (!nested) this.managedTransaction = true;
    try {
      const result = fn();
      this.db.exec(nested ? `RELEASE ${sp}` : 'COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec(nested ? `ROLLBACK TO ${sp}; RELEASE ${sp}` : 'ROLLBACK');
        // 只在明确回滚后执行，提交成功后抛错不能误删已发布的文件。
        const actions = this.rollbackActions?.splice(mark);
        if (actions?.length) {
          // 外层回滚已释放写锁。重新取得后再核对文件是否被其他事务登记。
          this.transaction(() => {
            for (const action of actions.reverse()) {
              try {
                action();
              } catch {
                // 个别文件无法清理时仍继续其他登记，不覆盖本次事务异常。
              }
            }
          });
        }
      } catch {
        // 事务可能已由 SQLite 自动回滚，保留原始异常向上抛出
      }
      throw error;
    } finally {
      if (!nested) {
        this.rollbackActions = undefined;
        this.managedTransaction = false;
      }
    }
  }

  getSetting(key: string): unknown {
    const row = this.query('SELECT value FROM settings WHERE key=?').get(key);
    return row ? JSON.parse(String(row.value)) : null;
  }

  setSetting(key: string, value: unknown): void {
    this.query('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(
      key,
      JSON.stringify(value),
    );
  }

  close(): void {
    this.db.close();
  }
}
