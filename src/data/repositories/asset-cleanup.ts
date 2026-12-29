/** 在卡片删除事务中登记附件回收意图，提交后按批校验并重试文件清理。 */
import { lstatSync, rmdirSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isValidAssetRelativePath } from '../../core/asset-path';
import { pendingAssetIds } from './cache-references';
import type { Repository } from '../database';
import { extractNodeAssetIds, hasSnapshotAssets } from './asset-repo';

type Store = Pick<Repository, 'dataDir' | 'db' | 'query' | 'transaction'>;
type Job = {
  owner: string;
  created: number;
  id: string;
  filename: string;
  mime: string;
  size: number;
  path: string;
  row: number;
  retired?: number;
};
type Batch = {
  jobs: Job[];
  keep: Set<string>;
  files: Map<string, string>;
  cursor: number;
  fileCursor: number;
  after: string;
  stamp: string;
};
const PREFIX = 'assetCleanup:';
const LIMIT = 128;
const PAGE = 1024;
const FILES_PER_TURN = 4;
const fold = (path: string) => path.replaceAll('\\', '/').toLowerCase();

function localPath(id: string, path: string): boolean {
  return isValidAssetRelativePath(id, path);
}

function unlinkFile(dataDir: string, job: Job): boolean {
  try {
    let at = join(dataDir, 'assets');
    const parts = job.path.split(/[\\/]/);
    const filename = parts.pop()!;
    for (const part of ['', ...parts]) {
      at = join(at, part);
      if (!lstatSync(at).isDirectory()) return false;
    }
    const file = join(at, filename);
    const info = lstatSync(file);
    if (!info.isFile() || info.size !== job.size || Math.trunc(info.mtimeMs) > job.created) return false;
    unlinkSync(file);
    const root = join(dataDir, 'assets');
    for (let parent = dirname(file); parent !== root && parent !== dirname(parent); parent = dirname(parent)) {
      try {
        rmdirSync(parent);
      } catch {
        break;
      }
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    console.error('[asset-cleanup-file]', job.id, error);
    return false;
  }
}

export class AssetCleanup {
  private scheduled = false;
  private restarts = 0;
  private next = '';
  private scan?: Batch;

  constructor(private readonly store: Store) {
    // 正常开库只做一次前缀索引探测；未完任务让到首轮事件之后。
    if (store.query("SELECT 1 FROM settings WHERE key GLOB 'assetCleanup:*' LIMIT 1").get()) this.defer();
  }

  capture(ids: string): boolean {
    const query = this.store.query.bind(this.store);
    const owner = this.identity();
    const common = `INSERT OR REPLACE INTO settings(key,value)
      SELECT 'assetCleanup:' || id, json_object('id',id,'filename',filename,'mime',mime,
        'size',size,'path',relative_path,'row',rowid,'owner',?,'created',?) FROM assets WHERE length(id)=64 AND id NOT GLOB '*[^a-f0-9]*' AND id IN `;
    let count = Number(
      query(common + '(SELECT asset_id FROM node_assets WHERE node_id IN (SELECT value FROM json_each(?)))').run(
        owner,
        Date.now(),
        ids,
      ).changes,
    );
    // 少数旧导入路径只写入了内嵌标记，取消逐附件全库查找。
    const fallback = new Set<string>();
    const save = () => {
      if (!fallback.size) return;
      count += Number(
        query(common + '(SELECT value FROM json_each(?))').run(owner, Date.now(), JSON.stringify([...fallback]))
          .changes,
      );
      fallback.clear();
    };
    for (const row of query(`SELECT content,answer,content_objects,answer_objects FROM nodes
      WHERE id IN (SELECT value FROM json_each(?)) AND
      (instr(content,'[[asset:') OR instr(answer,'[[asset:') OR
      ((content_objects<>'[]' OR answer_objects<>'[]') AND NOT EXISTS(SELECT 1 FROM node_assets WHERE node_id=nodes.id)))`).iterate(
      ids,
    )) {
      for (const id of extractNodeAssetIds(
        String(row.content),
        String(row.answer),
        String(row.content_objects),
        String(row.answer_objects),
      )) {
        fallback.add(id);
        if (fallback.size >= LIMIT) save();
      }
    }
    save();
    if (count) {
      this.next = '';
      this.scan = undefined;
      this.restarts = 0;
    }
    return count > 0;
  }

  // 文件身份不随普通关库重开而改变，复制或恢复出的新数据库不继承原库的删除权限。
  private identity(): string {
    const file = lstatSync(join(this.store.dataDir, 'library.sqlite'), { bigint: true });
    return [file.dev, file.ino, file.birthtimeNs].join(':');
  }

  private stamp(): string {
    const mark = this.store
      .query('SELECT total_changes() AS writes,data_version AS version FROM pragma_data_version')
      .get()!;
    return mark.writes + ':' + mark.version;
  }

  private read(): Batch | undefined {
    const rows = this.store
      .query(`SELECT key,value FROM settings WHERE key GLOB 'assetCleanup:*'
      AND key > ? ORDER BY key LIMIT ?`)
      .all(this.next, LIMIT);
    if (!rows.length) return;
    const batch: Batch = {
      jobs: [],
      keep: new Set(),
      files: new Map(),
      cursor: 0,
      fileCursor: 0,
      after: String(rows.at(-1)!.key),
      stamp: this.stamp(),
    };
    const owner = this.identity();
    for (const row of rows) {
      try {
        const job = JSON.parse(String(row.value)) as Job;
        if (
          !job ||
          typeof job.id !== 'string' ||
          typeof job.owner !== 'string' ||
          !Number.isSafeInteger(job.created) ||
          (job.retired !== undefined && job.retired !== 1) ||
          row.key !== PREFIX + job.id ||
          typeof job.path !== 'string' ||
          !localPath(job.id, job.path) ||
          !Number.isSafeInteger(job.size) ||
          job.size < 0 ||
          !Number.isSafeInteger(job.row) ||
          typeof job.filename !== 'string' ||
          typeof job.mime !== 'string'
        )
          continue;
        if (job.owner !== owner) batch.keep.add(job.id);
        batch.jobs.push(job);
        batch.files.set(fold(job.path), job.id);
      } catch (error) {
        console.error('[asset-cleanup-record]', row.key, error);
      }
    }
    if (batch.jobs.length) {
      const state = this.references(batch);
      for (const j of batch.jobs) {
        const status = state.get(j.id)!;
        if (status.referenced || (j.retired ? status.live : !status.same)) batch.keep.add(j.id);
      }
    }
    return batch;
  }

  private inspect(batch: Batch): boolean {
    if (batch.jobs.length === batch.keep.size) {
      batch.cursor = -1;
      batch.fileCursor = -1;
      return true;
    }
    const ids = new Set(batch.jobs.map(job => job.id));
    if (batch.cursor >= 0) {
      const next = this.store
        .query(
          'SELECT max(rowid) AS last, count(*) AS n FROM (SELECT rowid FROM nodes WHERE rowid>? ORDER BY rowid LIMIT ?)',
        )
        .get(batch.cursor, PAGE)!;
      for (const row of this.store
        .query(`SELECT content,answer,content_objects,answer_objects FROM nodes
        WHERE rowid>? AND rowid<=? AND (instr(content,'asset:') OR instr(answer,'asset:') OR
          content_objects<>'[]' OR answer_objects<>'[]')`)
        .iterate(batch.cursor, next.last!)) {
        for (const field of [row.content, row.answer, row.content_objects, row.answer_objects]) {
          if (typeof field !== 'string') continue;
          for (const match of field.matchAll(/[a-f0-9]{64}/g)) if (ids.has(match[0])) batch.keep.add(match[0]);
        }
      }
      batch.cursor = Number(next.n) < PAGE ? -1 : Number(next.last);
    }
    if (batch.fileCursor >= 0) {
      let n = 0;
      for (const row of this.store
        .query('SELECT rowid,id,relative_path FROM assets WHERE rowid>? ORDER BY rowid LIMIT ?')
        .iterate(batch.fileCursor, PAGE)) {
        batch.fileCursor = Number(row.rowid);
        const id = batch.files.get(fold(String(row.relative_path)));
        if (id && id !== row.id) batch.keep.add(id);
        n++;
      }
      if (n < PAGE) batch.fileCursor = -1;
    }
    return batch.cursor < 0 && batch.fileCursor < 0;
  }

  private references(batch: Batch): Map<string, { live: boolean; referenced: boolean; same: boolean }> {
    const pending = pendingAssetIds(this.store);
    const snapshots = hasSnapshotAssets(this.store)
      ? "OR EXISTS(SELECT 1 FROM local_snapshot_assets WHERE asset_id=(j.value->>'$.id'))"
      : '';
    const result = new Map<string, { live: boolean; referenced: boolean; same: boolean }>();
    for (const row of this.store
      .query(`SELECT j.value->>'$.id' AS id,a.rowid AS existing,
        a.rowid=(j.value->>'$.row') AND a.relative_path=(j.value->>'$.path') AND a.size=(j.value->>'$.size') AS same,
        EXISTS(SELECT 1 FROM node_assets WHERE asset_id=(j.value->>'$.id')) ${snapshots} AS referenced
      FROM json_each(?) j LEFT JOIN assets a ON a.id=(j.value->>'$.id')`)
      .iterate(JSON.stringify(batch.jobs))) {
      result.set(String(row.id), {
        live: row.existing != null,
        referenced: !!row.referenced || pending.has(String(row.id)),
        same: !!row.same,
      });
    }
    return result;
  }

  private clear(keys: string[]): void {
    if (keys.length)
      this.store.query('DELETE FROM settings WHERE key IN (SELECT value FROM json_each(?))').run(JSON.stringify(keys));
  }

  private retire(batch: Batch): void {
    const state = this.references(batch);
    const cancel: string[] = [],
      restore: Job[] = [],
      retire: string[] = [],
      ready: Job[] = [];
    for (const job of batch.jobs) {
      const current = state.get(job.id)!;
      if (batch.keep.has(job.id) || current.referenced || (job.retired ? current.live : !current.same)) {
        if (job.retired && !current.live && (batch.keep.has(job.id) || current.referenced)) restore.push(job);
        cancel.push(PREFIX + job.id);
        continue;
      }
      if (!job.retired) retire.push(job.id);
      ready.push(job);
    }
    if (restore.length)
      this.store
        .query(`INSERT OR IGNORE INTO assets(id,filename,mime,size,relative_path)
      SELECT value->>'$.id',value->>'$.filename',value->>'$.mime',value->>'$.size',value->>'$.path' FROM json_each(?)`)
        .run(JSON.stringify(restore));
    this.clear(cancel);
    if (retire.length) {
      const list = JSON.stringify(retire);
      this.store.query('DELETE FROM assets WHERE id IN (SELECT value FROM json_each(?))').run(list);
      this.store
        .query(`UPDATE settings SET value=json_set(value,'$.retired',1)
        WHERE key IN (SELECT 'assetCleanup:'||value FROM json_each(?))`)
        .run(list);
    }
    batch.jobs = ready;
    batch.stamp = this.stamp();
  }

  finalize(): () => void {
    const batch = this.prepare();
    return () => this.flush(batch);
  }

  private prepare(): Batch | undefined {
    const batch = this.read();
    if (batch && this.inspect(batch)) this.retire(batch);
    return batch;
  }

  retry(): void {
    this.restarts = 0;
    this.next = '';
    this.scan = undefined;
    this.flush();
  }

  private defer(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      if (this.store.db.isOpen && !this.store.db.isTransaction) this.flush();
    }).unref();
  }

  private flush(prepared?: Batch): void {
    if (this.store.db.isTransaction) {
      this.defer();
      return;
    }
    try {
      const batch = prepared ?? this.scan;
      if (
        !batch &&
        !this.store.query("SELECT 1 FROM settings WHERE key GLOB 'assetCleanup:*' AND key>? LIMIT 1").get(this.next)
      ) {
        this.next = '';
        return;
      }
      this.scan = undefined;
      const current =
        batch && batch.cursor < 0 && batch.fileCursor < 0
          ? batch
          : this.store.transaction(() => {
              if (!batch) return this.prepare();
              if (batch.stamp !== this.stamp()) {
                // 写入繁忙时不让兼容扫描持续空转；下次回收或重开会继续。
                if (++this.restarts > 3) return undefined;
                return this.prepare();
              }
              if (this.inspect(batch)) this.retire(batch);
              return batch;
            });
      if (!current) {
        this.next = '';
        return;
      }
      if (current.cursor >= 0 || current.fileCursor >= 0) {
        this.scan = current;
        this.defer();
        return;
      }
      // 再取写锁，排除核查完成后其他数据库连接新写的引用或重新登记。
      if (current.jobs.length) {
        const done = this.store.transaction(() => {
          if (current.stamp !== this.stamp()) return false;
          const owner = this.identity();
          const chunk = current.jobs.slice(0, FILES_PER_TURN);
          const state = this.references({ ...current, jobs: chunk });
          const finished: string[] = [];
          for (const job of chunk) {
            const ref = state.get(job.id)!;
            if (job.owner === owner && !ref.live && !ref.referenced && unlinkFile(this.store.dataDir, job))
              finished.push(PREFIX + job.id);
          }
          this.clear(finished);
          current.jobs.splice(0, chunk.length);
          current.stamp = this.stamp();
          return true;
        });
        if (!done) {
          if (++this.restarts <= 3) this.defer();
          return;
        }
        if (current.jobs.length) {
          this.scan = current;
          this.defer();
          return;
        }
      }
      this.restarts = 0;
      this.next = current.after;
      this.defer();
    } catch (error) {
      this.next = '';
      console.error('[asset-cleanup-retry]', error);
    }
  }
}
