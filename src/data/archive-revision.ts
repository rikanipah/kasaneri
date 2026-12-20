/** 从本机写入事务记录最后变动时间，持久化未归档标记，避免重启和后台轮询制造空版本。 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export function installArchiveRevision(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS main.archive_revision(
 id INTEGER PRIMARY KEY CHECK(id=1), revision TEXT NOT NULL, changed INTEGER NOT NULL);
 INSERT OR IGNORE INTO main.archive_revision VALUES(1,'',0)`);
  const tables = [
    'nodes',
    'node_assets',
    'node_tags',
    'system_cards',
    'system_folders',
    'review_decks',
    'deck_settings',
    'card_relations',
    'review_cards',
    'reading_state',
    'card_dependency_overrides',
    'trash',
    'settings',
    'library_generation',
  ];
  for (const table of tables) {
    for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
      const filter = table === 'settings' ? `WHEN ${op === 'DELETE' ? 'OLD' : 'NEW'}.key='studySettings'` : '';
      db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS archive_${table}_${op} AFTER ${op} ON main.${table} ${filter}
 BEGIN UPDATE archive_revision SET revision=hex(randomblob(16)),changed=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE id=1; END`);
    }
  }
}

export function archiveRevision(library: string) {
  const file = join(library, 'library.sqlite');
  if (!existsSync(file)) return;
  const db = new DatabaseSync(file, { readOnly: true, timeout: 3000 });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='archive_revision' AND type='table'").get()) return;
    const row = db.prepare('SELECT revision,changed FROM archive_revision WHERE id=1').get();
    const head = db.prepare("SELECT value FROM settings WHERE key='localArchiveHead'").get();
    if (row?.revision)
      return {
        revision: String(row.revision),
        changed: Number(row.changed),
        head: head ? JSON.parse(String(head.value)) : undefined,
      };
  } finally {
    db.close();
  }
}

export function setArchiveHead(file: string, id: string, revision: string) {
  const db = new DatabaseSync(file, { timeout: 3000 });
  try {
    db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('localArchiveHead',?)").run(
      JSON.stringify({ id, revision }),
    );
  } finally {
    db.close();
  }
}
