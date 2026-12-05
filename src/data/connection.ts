import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const MAX_CACHED_STATEMENTS = 128;

export class SqlCore {
  readonly db: DatabaseSync;
  private statements = new Map<string, StatementSync>();

  constructor(readonly dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(join(dataDir, 'library.sqlite'));

    this.db.exec('PRAGMA cache_size=-16384');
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

  transaction<T>(fn: () => T): T {
    const nested = this.db.isTransaction;
    this.db.exec(nested ? 'SAVEPOINT nested_write' : 'BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec(nested ? 'RELEASE nested_write' : 'COMMIT');
      return result;
    } catch (error) {
      this.db.exec(nested ? 'ROLLBACK TO nested_write; RELEASE nested_write' : 'ROLLBACK');
      throw error;
    }
  }

  getSetting(key: string): unknown {
    const row = this.query('SELECT value FROM settings WHERE key=?').get(key);
    return row ? JSON.parse(String(row.value)) : null;
  }

  setSetting(key: string, value: unknown): void {
    this.query('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(key, JSON.stringify(value));
  }

  close(): void {
    this.db.close();
  }
}
