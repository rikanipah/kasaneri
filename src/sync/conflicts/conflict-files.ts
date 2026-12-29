/** 同步冲突文件与裁决历史的磁盘读写、归档及旧裁决迁移。 */
import { constants, copyFileSync, existsSync, lstatSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { t } from '../../core/i18n';
import type { SyncConflictItem, SyncConflictResolution } from '../../core/model';
import { countScheduleConflicts } from '../../core/sync-conflict-counts';
import { scheduleConflictFile, type StoredScheduleConflict } from './conflict-store';
import { isConflictFile } from './resolve-conflict';

type DecisionState = {
  superseded?: boolean;
  obsolete?: boolean;
  resolution?: SyncConflictResolution | null;
  dispute?: unknown;
};

function completeDecision(value: DecisionState | undefined) {
  if (!value) return false;
  const { resolution, dispute } = value;
  if (
    resolution !== null &&
    (!resolution ||
      !['local', 'incoming'].includes(resolution.choice) ||
      !Number.isFinite(resolution.at) ||
      typeof resolution.operationId !== 'string' ||
      !resolution.operationId)
  )
    return false;
  return (
    dispute === null ||
    (typeof dispute === 'object' &&
      'local' in dispute &&
      'incoming' in dispute &&
      !!dispute.local &&
      !!dispute.incoming)
  );
}

// 旧文件名不一定能重新生成。对比卡片和操作身份，允许备份恢复后对端地址改变。
function sameConflict(a: StoredScheduleConflict['detail'], b: Partial<StoredScheduleConflict['detail']>) {
  return (
    a.nodeId === b.nodeId &&
    a.opId === b.opId &&
    a.opAt === b.opAt &&
    a.localAt === b.localAt &&
    a.local?.id === b.local?.id &&
    a.incoming?.id === b.incoming?.id
  );
}

// 删除请求可能来自尚未刷新的窗口。只核对当前卡片，缺少磁盘副本时仍可使用数据库原件。
export function verifyScheduleSource(dir: string, record: StoredScheduleConflict) {
  if (!isConflictFile(record.file)) throw Error(t('无效的冲突选择。'));
  try {
    const disk = JSON.parse(readFileSync(join(dir, record.file), 'utf8'));
    if (disk && sameConflict(record.detail, disk)) return;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return;
    // Linux 将父路径被普通文件占用报告为 ENOTDIR。仅确认该目录本身是文件时才使用库中原件。
    if (code === 'ENOTDIR' && lstatSync(dir, { throwIfNoEntry: false })?.isFile()) return;
  }
  throw Error(t('排程文件与数据库记录不一致，已停用此处的选择和删除。'));
}

export interface ConflictFilesDeps {
  dataDir: string;
  call: <T = unknown>(action: string, payload?: unknown) => Promise<T>;
  writeLog: (scope: string, detail: unknown) => void;
  onConflictCount: (count: number) => void;
}

// 旧窗口可能看不到新出现的排程错配。内容版本也可能代表删除。
export async function checkConflictDeletion(
  database: Pick<ConflictFilesDeps, 'call'>,
  dir: string,
  nodeId: string,
  selected?: string,
) {
  const records = await database.call<StoredScheduleConflict[]>('syncConflictRecords');
  for (const record of records) {
    if (record.detail.nodeId !== nodeId) continue;
    try {
      verifyScheduleSource(dir, record);
    } catch (error) {
      if (selected) {
        const items = await database.call<SyncConflictItem[]>('syncContentConflicts');
        const item = items.find(row => row.kind === 'content' && row.nodeId === nodeId);
        if (item?.kind === 'content' && item.versions.some(v => v.id === selected && v.value)) return;
      }
      throw error;
    }
  }
}

export function createConflictFiles({ dataDir, call, writeLog, onConflictCount }: ConflictFilesDeps) {
  const conflictsDir = join(dataDir, 'conflicts');
  const contentHistoryFile = join(conflictsDir, 'content-history.jsonl');
  let countVersion = 0;
  let countNeedsRetry = false;
  let promotion: Promise<void> | undefined;

  async function writeConflicts(
    list: Parameters<typeof scheduleConflictFile>[0][],
    peer: string,
    peerDeviceId?: string,
  ) {
    try {
      await mkdir(conflictsDir, { recursive: true });
      const sourceDevice = typeof peerDeviceId === 'string' && peerDeviceId ? peerDeviceId : undefined;
      for (const item of list) {
        const name = scheduleConflictFile(item);
        await call('syncRememberConflict', {
          file: name,
          detail: item,
          peer,
          ...(sourceDevice ? { peerDeviceId: sourceDevice } : {}),
        });
        const file = join(conflictsDir, name);
        await writeFile(
          file,
          JSON.stringify(
            { at: item.opAt, peer, ...(sourceDevice ? { peerDeviceId: sourceDevice } : {}), ...item },
            null,
            2,
          ),
          'utf8',
        );
      }
      await refreshScheduleCount();
    } catch (error) {
      writeLog('sync:conflict-write', error);
    }
  }

  async function appendContentHistory(entry: {
    at: number;
    nodeId: string;
    choice: string;
    versionId: string;
    title: string;
  }) {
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
        .map((item: { at?: unknown; nodeId?: unknown; choice?: unknown; versionId?: unknown; title?: unknown }) => ({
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

  async function archiveConflict(name: string, reason: string, selected = false) {
    try {
      if (!isConflictFile(name)) return;
      const from = join(conflictsDir, name);
      if (!existsSync(from)) {
        await call('syncArchiveConflict', { file: name, reason });
        return;
      }
      const to = join(conflictsDir, 'resolved');
      const dest = join(to, name);
      if (lstatSync(dest, { throwIfNoEntry: false })?.isFile()) {
        // 手选已提交，登记库内历史。完整查询遇到同名备份时不改写任一原件。
        if (selected) await call('syncArchiveConflict', { file: name, reason });
        return;
      }
      await mkdir(to, { recursive: true });
      // 同名历史可能来自旧备份。只允许新建归档，复制失败时保留原件。
      copyFileSync(from, dest, constants.COPYFILE_EXCL);
      unlinkSync(from);
      await call('syncArchiveConflict', { file: name, reason });
      writeLog(t('冲突记录已归档'), { file: name, reason });
    } catch (error) {
      writeLog('sync:conflict-archive', { file: name, reason, error: String(error) });
    }
  }

  async function readScheduleConflict(file: string) {
    const records = await call<StoredScheduleConflict[]>('syncConflictRecords', { includeArchived: true });
    const record = records.find(item => item.file === file);
    if (!record) return JSON.parse(readFileSync(join(conflictsDir, file), 'utf8'));
    verifyScheduleSource(conflictsDir, record);
    return record.detail;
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

  // 轻量状态与完整列表共用筛选规则。自动刷新只读，不能迁移旧文件或代替用户归档。
  async function scanScheduleConflicts(readOnly: boolean, version: number): Promise<SyncConflictItem[]> {
    const canWrite = () => !readOnly && version === countVersion;
    const damaged = new Set<string>();
    let directoryReadFailed = false;
    const canArchive = (file: string) => !directoryReadFailed && canWrite() && !damaged.has(file);
    let complete = true;
    let names: string[] = [];
    try {
      if (!readOnly) await mkdir(conflictsDir, { recursive: true });
      names = readdirSync(conflictsDir)
        .filter(name => name.endsWith('.json'))
        .sort()
        .reverse();
    } catch (error) {
      // 目录被普通文件占用时仍能从数据库恢复冲突。权限或设备故障不应被当作零项。
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EEXIST') {
        if (readOnly) throw error;
        directoryReadFailed = true;
        complete = false;
      }
    }
    const rawFiles = names.map(name => {
      let info: {
        at?: unknown;
        nodeId?: unknown;
        peer?: unknown;
        peerDeviceId?: unknown;
        opAt?: unknown;
        opId?: unknown;
        localAt?: unknown;
        reason?: unknown;
        local?: unknown;
        incoming?: unknown;
      } = {};
      try {
        const value = JSON.parse(readFileSync(join(conflictsDir, name), 'utf8'));
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid conflict file');
        info = value;
      } catch (error) {
        if (readOnly) throw error;
        complete = false;
        // 损坏文件保留原位，仍可读取数据库原件和其他正常记录。
        damaged.add(name);
      }
      const peerDeviceId = typeof info.peerDeviceId === 'string' && info.peerDeviceId ? info.peerDeviceId : undefined;
      return {
        kind: 'schedule' as const,
        file: name,
        at: Number(info.at || 0),
        nodeId: String(info.nodeId || ''),
        peer: String(info.peer || ''),
        ...(peerDeviceId ? { peerDeviceId } : {}),
        detail: info,
        selectable: isConflictFile(name) && !!info.local && !!info.incoming,
      };
    });
    const persisted = await call<(StoredScheduleConflict & { referenceOnly?: boolean })[]>('syncConflictRecords', {
      diskFiles: names,
    });
    if (!Array.isArray(persisted)) throw Error('Missing conflict records');
    const byFile = new Map(rawFiles.map(item => [item.file, item]));
    const stored = new Map(persisted.map(record => [record.file, record]));
    for (const item of rawFiles) {
      const record = stored.get(item.file);
      if (record && !sameConflict(record.detail, item.detail as Partial<StoredScheduleConflict['detail']>)) {
        damaged.add(item.file);
        byFile.delete(item.file);
        continue;
      }
      if (record?.archived && record.reason === 'content-deletion') {
        byFile.delete(item.file);
        continue;
      }
      if (
        canWrite() &&
        item.nodeId &&
        isConflictFile(item.file) &&
        (!record || (!record.peer && item.peer) || (!record.peerDeviceId && item.peerDeviceId))
      ) {
        await call('syncRememberConflict', {
          file: item.file,
          detail: item.detail,
          peer: item.peer,
          ...(item.peerDeviceId ? { peerDeviceId: item.peerDeviceId } : {}),
        });
      }
    }
    for (const record of persisted) {
      if (record.referenceOnly) continue;
      byFile.set(record.file, {
        kind: 'schedule',
        file: record.file,
        at: record.at,
        nodeId: record.detail.nodeId,
        peer: record.peer,
        ...(record.peerDeviceId ? { peerDeviceId: record.peerDeviceId } : {}),
        detail: record.detail,
        ...(damaged.has(record.file) ? { sourceMismatch: true } : {}),
        selectable: !damaged.has(record.file) && !!record.detail.local && !!record.detail.incoming,
      });
    }
    const raw = [...byFile.values()].sort((a, b) => b.at - a.at || b.file.localeCompare(a.file));
    const resolutions = await call<Record<string, DecisionState>>('syncConflictResolutions', {
      checkObsolete: raw.length > 1,
      items: raw.map(({ file, detail }) => ({ file, detail })),
    });
    if (!resolutions || typeof resolutions !== 'object' || Array.isArray(resolutions))
      throw Error('Missing conflict resolutions');
    const items: SyncConflictItem[] = [];
    for (const item of raw) {
      if (!item.nodeId) {
        if (canArchive(item.file)) await archiveConflict(item.file, '缺少卡片编号');
        continue;
      }
      const resolved = resolutions[item.file];
      if (readOnly && isConflictFile(item.file) && !completeDecision(resolved))
        throw Error('Incomplete conflict resolution');
      if (resolved?.resolution && !resolved.dispute) {
        if (canArchive(item.file)) await archiveConflict(item.file, '已经选择过');
        continue;
      }
      if (resolved?.dispute) {
        items.push({ ...item, ...resolved });
        continue;
      }
      let obsolete = resolved?.obsolete;
      if (obsolete === undefined) {
        try {
          obsolete = await call<boolean>('syncConflictObsolete', { conflict: item.detail });
        } catch (error) {
          if (readOnly) throw error;
          complete = false;
        }
      }
      if (typeof obsolete !== 'boolean') {
        if (readOnly) throw Error('Missing conflict state');
        complete = false;
        obsolete = false;
      }
      if (obsolete) {
        if (canArchive(item.file))
          await archiveConflict(
            item.file,
            resolved?.superseded ? '已被最新选择取代' : '卡片在那之后又更新，两侧排程都已过期',
          );
        continue;
      }
      items.push({ ...item, resolution: resolved?.resolution, dispute: resolved?.dispute });
    }
    if (version === countVersion) {
      countNeedsRetry = !complete;
      if (complete) onConflictCount(countScheduleConflicts(items));
    }
    return items;
  }

  async function refreshScheduleCount() {
    const version = ++countVersion;
    try {
      await scanScheduleConflicts(true, version);
      return version === countVersion;
    } catch (error) {
      if (version === countVersion) countNeedsRetry = true;
      writeLog('sync:conflict-count', error);
      return false;
    }
  }

  async function listScheduleConflicts() {
    const version = ++countVersion;
    try {
      return await scanScheduleConflicts(false, version);
    } catch {
      if (version === countVersion) countNeedsRetry = true;
      return [];
    }
  }

  return {
    needsScheduleCount: () => countNeedsRetry,
    refreshScheduleCount,
    conflictsDir,
    writeConflicts,
    appendContentHistory,
    readContentHistory,
    archiveConflict,
    readScheduleConflict,
    promoteLegacyDecisions,
    listScheduleConflicts,
  };
}
