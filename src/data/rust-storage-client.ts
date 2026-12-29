/** 跨端共享 Rust Schema 48 存储客户端（封装 kn-storage-v48 与内置 SQLite 通道）。 */
import { getRustCore, type RustCoreNative } from '../core/rust-core';

export interface RustOpenLibraryResult {
  handle: number;
  dataDir: string;
  schemaVersion: number;
  sqliteVersion: string;
  ascendingTodoPriority: boolean;
}

export interface RustStorageInfo {
  count: number;
  schemaVersion: number;
  sqliteVersion: string;
  ftsUnindexed: number;
  reviewCards: number;
  readingCards: number;
  reviewLogs: number;
  readingLogs: number;
}

export interface RustInvariantViolation {
  invariant: string;
  detail: string;
}

export interface RustInvariantReport {
  ok: boolean;
  violations: RustInvariantViolation[];
}

export interface RustQueryPlanEntry {
  name: string;
  plan: string[];
  usesIndex: boolean;
}

export interface RustTreeOutlineContainer {
  id: string;
  parentId: string | null;
  title: string;
  position: number;
  totalCount: number;
  dueCount: number;
}

export type RustTreeOutline = RustTreeOutlineContainer[];

export interface RustTreeChildItem {
  id: string;
  kind: string;
  parentId: string | null;
  folderId: string | null;
  reviewDeckId: string | null;
  systemFolderId: string | null;
  systemParentId: string | null;
  title: string;
  position: number;
  priority: number | null;
  updatedAt: string;
  hasChildren: boolean;
  dueAt: number | null;
  stage: number | null;
}

export interface RustTreeChildrenPage {
  items: RustTreeChildItem[];
  hasMore: boolean;
  nextPosition: number | null;
  nextId: string | null;
}

export interface RustCardDetail {
  id: string;
  parentId: string | null;
  folderId: string | null;
  sourceId: string | null;
  kind: string;
  title: string;
  content: string;
  answer: string;
  contentObjects: string;
  answerObjects: string;
  anchor: string | null;
  position: number;
  priority: number | null;
  revision: number;
  metadata: string;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  tags: string[];
  reviewDeckId: string | null;
  reviewStage: number | null;
  reviewDueAt: number | null;
  reviewEnabled: number | null;
  reviewStateJson: string | null;
  readingDueAt: number | null;
  readingIntervalMs: number | null;
  readingReps: number | null;
  readingEnabled: number | null;
  systemFolderId: string | null;
  systemParentId: string | null;
}

export interface RustBrowsePage {
  items: Array<{
    id: string;
    kind: string;
    title: string;
    folderId: string | null;
    reviewDeckId: string | null;
    systemFolderId: string | null;
    updatedAt: string;
    createdAt: string;
    priority: number | null;
    stage: number | null;
    dueAt: number | null;
    tags: string[];
  }>;
  hasMore: boolean;
  nextUpdatedAt: string | null;
  nextId: string | null;
}

export interface RustLegacyMigrationSummary {
  foldersImported: number;
  decksImported: number;
  systemFoldersImported: number;
  cardsImported: number;
  reviewLogsImported: number;
  readingLogsImported: number;
  relationsImported: number;
  prerequisitesImported: number;
}

export type RustSqlParam =
  | { t: 'Null' }
  | { t: 'Int'; v: number }
  | { t: 'Real'; v: number }
  | { t: 'Text'; v: string }
  | { t: 'Blob'; v: number[] };

interface RustSqlRowsOutcome {
  columns: string[];
  rows: RustSqlParam[][];
}

function requireCore(): RustCoreNative {
  const core = getRustCore();
  if (!core) throw new Error('Rust 核心（core-rs）未加载，无法打开 Schema 48 存储');
  return core;
}

function encodeSqlParam(value: unknown): RustSqlParam {
  if (value === null || value === undefined) return { t: 'Null' };
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) ? { t: 'Int', v: value } : { t: 'Real', v: value };
  }
  if (typeof value === 'string') return { t: 'Text', v: value };
  if (typeof value === 'boolean') return { t: 'Int', v: value ? 1 : 0 };
  if (value instanceof Uint8Array) return { t: 'Blob', v: Array.from(value) };
  return { t: 'Text', v: String(value) };
}

function decodeSqlParam(param: RustSqlParam): unknown {
  switch (param.t) {
    case 'Null':
      return null;
    case 'Int':
    case 'Real':
    case 'Text':
      return param.v;
    case 'Blob':
      return Uint8Array.from(param.v);
  }
}

function decodeRows<T>(outcome: RustSqlRowsOutcome): T[] {
  return outcome.rows.map(cells => {
    const entries: Array<[string, unknown]> = [];
    for (let i = 0; i < outcome.columns.length; i++) {
      entries.push([outcome.columns[i], decodeSqlParam(cells[i])]);
    }
    return Object.fromEntries(entries) as T;
  });
}

export class RustStorageSession {
  private readonly core: RustCoreNative;
  readonly handle: number;
  readonly dataDir: string;
  readonly schemaVersion: number;
  readonly sqliteVersion: string;
  readonly ascendingTodoPriority: boolean;
  private closed = false;

  private constructor(core: RustCoreNative, opened: RustOpenLibraryResult) {
    this.core = core;
    this.handle = opened.handle;
    this.dataDir = opened.dataDir;
    this.schemaVersion = opened.schemaVersion;
    this.sqliteVersion = opened.sqliteVersion;
    this.ascendingTodoPriority = opened.ascendingTodoPriority;
  }

  static open(dataDir: string, initIfEmpty = true): RustStorageSession {
    const core = requireCore();
    const opened = JSON.parse(core.storageOpenJson(dataDir, initIfEmpty)) as RustOpenLibraryResult;
    return new RustStorageSession(core, opened);
  }

  info(): RustStorageInfo {
    return JSON.parse(this.core.storageInfoJson(this.handle)) as RustStorageInfo;
  }

  assertInvariants(): RustInvariantReport {
    return JSON.parse(this.core.storageAssertInvariantsJson(this.handle)) as RustInvariantReport;
  }

  auditPlans(): RustQueryPlanEntry[] {
    return JSON.parse(this.core.storageAuditPlansJson(this.handle)) as RustQueryPlanEntry[];
  }

  ftsSync(nodeId: string, deferBody = false): void {
    this.core.storageFtsSync(this.handle, nodeId, deferBody);
  }

  ftsDelete(nodeId: string): void {
    this.core.storageFtsDelete(this.handle, nodeId);
  }

  ftsFlush(limit?: number): number {
    return this.core.storageFtsFlush(this.handle, limit ?? null);
  }

  treeOutline(zone: 'todo' | 'review' | 'system', nowMs = Date.now()): RustTreeOutline {
    return JSON.parse(this.core.storageTreeOutlineJson(this.handle, zone, nowMs)) as RustTreeOutline;
  }

  treeChildren(req: {
    zone: 'todo' | 'review' | 'system';
    containerId?: string | null;
    parentId?: string | null;
    afterPosition?: number | null;
    afterId?: string | null;
    limit?: number;
  }): RustTreeChildrenPage {
    return JSON.parse(this.core.storageTreeChildrenJson(this.handle, JSON.stringify(req))) as RustTreeChildrenPage;
  }

  cardGet(id: string): RustCardDetail | null {
    return JSON.parse(this.core.storageCardGetJson(this.handle, id)) as RustCardDetail | null;
  }

  cardCreate(req: {
    id?: string;
    kind: 'folder' | 'topic' | 'material' | 'cloze';
    parentId: string;
    folderId?: string | null;
    sourceId?: string | null;
    title: string;
    content?: string;
    answer?: string;
    position?: number;
    priority?: number | null;
    reviewDeckId?: string | null;
    systemFolderId?: string | null;
    nowMs?: number;
  }): RustCardDetail {
    return JSON.parse(this.core.storageCardCreateJson(this.handle, JSON.stringify(req))) as RustCardDetail;
  }

  cardSave(req: {
    id: string;
    title?: string;
    content?: string;
    answer?: string;
    contentObjects?: string;
    answerObjects?: string;
    priority?: number | null;
    metadata?: string;
    tags?: string[];
    deferFts?: boolean;
  }): RustCardDetail {
    return JSON.parse(this.core.storageCardSaveJson(this.handle, JSON.stringify(req))) as RustCardDetail;
  }

  browse(req: {
    query: string;
    scope?: string;
    containerId?: string | null;
    afterUpdatedAt?: string | null;
    afterId?: string | null;
    limit?: number;
  }): RustBrowsePage {
    return JSON.parse(this.core.storageBrowseJson(this.handle, JSON.stringify(req))) as RustBrowsePage;
  }

  migrateLegacySnapshot(snapshotJson: string): RustLegacyMigrationSummary {
    return JSON.parse(
      this.core.storageMigrateLegacySnapshotJson(this.handle, snapshotJson),
    ) as RustLegacyMigrationSummary;
  }

  backupMain(destPath: string): void {
    this.core.storageBackupMain(this.handle, destPath);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.core.storageClose(this.handle);
  }
}

export class RustSqliteConnection {
  private readonly core: RustCoreNative;
  private readonly handle: number;
  private closed = false;

  constructor(path: string, readOnly = false) {
    this.core = requireCore();
    this.handle = this.core.sqlOpen(path, readOnly);
  }

  exec(sql: string): void {
    this.core.sqlExec(this.handle, sql);
  }

  run(sql: string, ...params: unknown[]): { changes: number; lastInsertRowid: number } {
    const encoded = JSON.stringify(params.map(encodeSqlParam));
    return JSON.parse(this.core.sqlRunJson(this.handle, sql, encoded)) as {
      changes: number;
      lastInsertRowid: number;
    };
  }

  get<T>(sql: string, ...params: unknown[]): T | undefined {
    const encoded = JSON.stringify(params.map(encodeSqlParam));
    const parsed = JSON.parse(this.core.sqlQueryJson(this.handle, sql, encoded, true)) as RustSqlRowsOutcome;
    return decodeRows<T>(parsed)[0];
  }

  all<T>(sql: string, ...params: unknown[]): T[] {
    const encoded = JSON.stringify(params.map(encodeSqlParam));
    const parsed = JSON.parse(this.core.sqlQueryJson(this.handle, sql, encoded, false)) as RustSqlRowsOutcome;
    return decodeRows<T>(parsed);
  }

  get inTransaction(): boolean {
    return this.core.sqlInTransaction(this.handle);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.core.sqlClose(this.handle);
  }
}
