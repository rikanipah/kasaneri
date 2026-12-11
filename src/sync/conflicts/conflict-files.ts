/** 同步冲突文件与裁决历史的磁盘读写、归档及旧裁决迁移。 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { appendFile, mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { t } from '../../core/i18n';
import type { SyncConflictItem, SyncConflictResolution } from '../../core/model';
import { scheduleConflictFile, type StoredScheduleConflict } from './conflict-store';
import { isConflictFile } from './resolve-conflict';

export interface ConflictFilesDeps {
  dataDir: string;
  call: <T = unknown>(action: string, payload?: unknown) => Promise<T>;
  writeLog: (scope: string, detail: unknown) => void;
  onConflictCount: (count: number) => void;
}

export function createConflictFiles({ dataDir, call, writeLog, onConflictCount }: ConflictFilesDeps) {
  const conflictsDir = join(dataDir, 'conflicts');
  const contentHistoryFile = join(conflictsDir, 'content-history.jsonl');
  let promotion: Promise<void> | undefined;

  function countConflicts(): number {
    try {
      return readdirSync(conflictsDir).filter(name => name.endsWith('.json')).length;
    } catch {
      return 0;
    }
  }

  async function writeConflicts(list: any[], peer: string) {
    try {
      await mkdir(conflictsDir, { recursive: true });
      for (const item of list) {
        const name = scheduleConflictFile(item);
        await call('syncRememberConflict', { file: name, detail: item, peer });
        const file = join(conflictsDir, name);
        await writeFile(file, JSON.stringify({ at: item.opAt, peer, ...item }, null, 2), 'utf8');
      }
      onConflictCount(countConflicts());
    } catch (error) {
      writeLog('sync:conflict-write', error);
    }
  }

  async function appendContentHistory(entry: Record<string, unknown>) {
    try {
      await mkdir(conflictsDir, { recursive: true });
      await appendFile(contentHistoryFile, JSON.stringify(entry) + '\n', 'utf8');
    } catch (error) {
      writeLog('sync:conflict-history', error);
    }
  }

  function readContentHistory(
    limit = 100,
  ): Array<{ at: number; nodeId: string; choice: string; versionId: string; title: string }> {
    try {
      return readFileSync(contentHistoryFile, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .slice(-limit)
        .map(line => {
          try {
            return JSON.parse(line);
          } catch {
            return null;
          }
        })
        .filter(Boolean)
        .map((item: any) => ({
          at: Number(item.at) || 0,
          nodeId: String(item.nodeId || ''),
          choice: String(item.choice || ''),
          versionId: String(item.versionId || ''),
          title: String(item.title || ''),
        }))
        .sort((a, b) => b.at - a.at);
    } catch {
      return [];
    }
  }

  async function archiveConflict(name: string, reason: string) {
    try {
      if (!isConflictFile(name)) return;
      const from = join(conflictsDir, name);
      if (!existsSync(from)) {
        await call('syncArchiveConflict', { file: name, reason });
        return;
      }
      const to = join(conflictsDir, 'resolved');
      await mkdir(to, { recursive: true });
      await rename(from, join(to, name));
      await call('syncArchiveConflict', { file: name, reason });
      writeLog(t('冲突记录已归档'), { file: name, reason });
    } catch (error) {
      writeLog('sync:conflict-archive', { file: name, reason, error: String(error) });
    }
  }

  async function readScheduleConflict(file: string) {
    const records = await call<StoredScheduleConflict[]>('syncConflictRecords', { includeArchived: true });
    const record = records.find(item => item.file === file);
    return record?.detail ?? JSON.parse(readFileSync(join(conflictsDir, file), 'utf8'));
  }

  function promoteLegacyDecisions() {
    return (promotion ??= (async () => {
      const items = await call<Array<{ file: string; choice: unknown }>>('syncLegacyDecisions');
      for (const { file, choice } of items) {
        if (!isConflictFile(file) || !existsSync(join(conflictsDir, file))) continue;
        try {
          const conflict = await readScheduleConflict(file);
          await call('syncResolveConflict', { file, choice, conflict });
        } catch (error) {
          writeLog(t('同步历史选择'), error);
        }
      }
    })().catch(error => {
      promotion = undefined;
      throw error;
    }));
  }

  async function listScheduleConflicts(): Promise<SyncConflictItem[]> {
    try {
      let names: string[] = [];
      try {
        await mkdir(conflictsDir, { recursive: true });
        names = readdirSync(conflictsDir)
          .filter(name => name.endsWith('.json'))
          .sort()
          .reverse();
      } catch {
        // 冲突目录尚未创建时视为空列表
      }
      const rawFiles = names.map(name => {
        let info: any = {};
        try {
          info = JSON.parse(readFileSync(join(conflictsDir, name), 'utf8'));
        } catch {
          // 历史损坏冲突文件降级为空对象，不阻塞其余列表加载
        }
        return {
          kind: 'schedule' as const,
          file: name,
          at: Number(info.at || 0),
          nodeId: String(info.nodeId || ''),
          peer: String(info.peer || ''),
          detail: info,
          selectable: isConflictFile(name) && !!info.local && !!info.incoming,
        };
      });
      for (const item of rawFiles)
        if (item.nodeId && isConflictFile(item.file)) {
          await call('syncRememberConflict', { file: item.file, detail: item.detail, peer: item.peer });
        }
      const persisted = await call<StoredScheduleConflict[]>('syncConflictRecords');
      const byFile = new Map(rawFiles.map(item => [item.file, item]));
      for (const record of persisted)
        byFile.set(record.file, {
          kind: 'schedule',
          file: record.file,
          at: record.at,
          nodeId: record.detail.nodeId,
          peer: record.peer,
          detail: record.detail,
          selectable: !!record.detail.local && !!record.detail.incoming,
        });
      const raw = [...byFile.values()].sort((a, b) => b.at - a.at || b.file.localeCompare(a.file));
      const resolutions = await call<Record<string, { resolution?: SyncConflictResolution | null; dispute?: unknown }>>(
        'syncConflictResolutions',
        { items: raw.map(({ file, detail }) => ({ file, detail })) },
      );
      const items: SyncConflictItem[] = [];
      for (const item of raw) {
        if (!item.nodeId) {
          await archiveConflict(item.file, '缺少卡片编号');
          continue;
        }
        const resolved = resolutions[item.file];
        if (resolved?.resolution && !resolved.dispute) {
          await archiveConflict(item.file, '已经选择过');
          continue;
        }
        if (resolved?.dispute) {
          items.push({ ...item, ...resolved });
          continue;
        }
        if (
          !resolved?.resolution &&
          (await call('syncConflictObsolete', { conflict: item.detail }).catch(() => false))
        ) {
          await archiveConflict(item.file, '卡片在那之后又更新，两侧排程都已过期');
          continue;
        }
        items.push({ ...item, ...resolved });
      }
      onConflictCount(items.length);
      return items;
    } catch {
      return [];
    }
  }

  return {
    conflictsDir,
    writeConflicts,
    countConflicts,
    appendContentHistory,
    readContentHistory,
    archiveConflict,
    readScheduleConflict,
    promoteLegacyDecisions,
    listScheduleConflicts,
  };
}
