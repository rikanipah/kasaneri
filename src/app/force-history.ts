/** 本机强制同步历史：按资料库隔离、校验并原子保存最近的操作结果。 */
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { RestoreOffer } from '../core/model';

/** 缺少本机台账时只展示可核实的发起记录，不推断接收设备或覆盖结果。 */
export function includeForceOrigin(history: ForceHistoryEntry[], offer: RestoreOffer | undefined, label: string, result: string) {
  if (!offer?.force || !offer.initiatorName?.trim() || !offer.createdAt ||
      !Number.isSafeInteger(offer.createdAt) || !Number.isFinite(new Date(offer.createdAt).getTime())) return history;
  if (history.some(row => row.decisionId ? row.decisionId === offer.generation :
      row.at === offer.createdAt && row.device === offer.initiatorName)) return history;
  const origin = { at: offer.createdAt, device: offer.initiatorName, direction: label, result, decisionId: offer.generation };
  return [...history, origin].sort((a, b) => b.at - a.at);
}

const maxEntries = 200;
const dirName = 'force-history';
const maxText = 4000;
const maxBackup = 256;
const decisionIdPattern = /^[A-Za-z0-9_-]{1,120}$/;
// 单条上限约 25 KB（含中文 UTF-8 与转义），200 条约 5 MB，留足余量。
const maxFileSize = 8 * 1024 * 1024;

export type ForceHistoryEntry = {
  at: number;
  device: string;
  direction: string;
  result: string;
  backup?: string;
  decisionId?: string;
};

const cleanText = (value: unknown, limit: number) => (typeof value === 'string' ? value.trim().slice(0, limit) : '');

function sanitize(raw: unknown): ForceHistoryEntry | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const row = raw as Partial<ForceHistoryEntry>;
  if (typeof row.at !== 'number' || !Number.isSafeInteger(row.at) || row.at <= 0) return undefined;
  const device = cleanText(row.device, 80);
  const direction = cleanText(row.direction, maxText);
  const result = cleanText(row.result, maxText);
  if (!device || !direction || !result) return undefined;
  const backup = cleanText(row.backup, maxBackup);
  const decisionId =
    typeof row.decisionId === 'string' && decisionIdPattern.test(row.decisionId) ? row.decisionId : '';
  return {
    at: row.at,
    device,
    direction,
    result,
    ...(backup ? { backup } : {}),
    ...(decisionId ? { decisionId } : {}),
  };
}

function historyFile(stateDir: string, sharedId: string): string {
  const safe = sharedId
    .trim()
    .replace(/[^A-Za-z0-9_-]/g, '_')
    .slice(0, 120);
  const name = safe || 'shared';
  return join(stateDir, dirName, `${name}.json`);
}

function readRows(path: string): ForceHistoryEntry[] {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info || !info.isFile() || info.size > maxFileSize) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    const rows: ForceHistoryEntry[] = [];
    for (const item of parsed) {
      const entry = sanitize(item);
      if (entry) rows.push(entry);
    }
    return rows;
  } catch {
    return [];
  }
}

/** 读取某库全部历史，按时间倒序（最新在前）；失败返回空数组。 */
export function readForceHistory(stateDir: string, sharedId: string): ForceHistoryEntry[] {
  try {
    if (!stateDir || !sharedId) return [];
    return readRows(historyFile(stateDir, sharedId)).sort((a, b) => b.at - a.at);
  } catch {
    return [];
  }
}

/** 追加一条历史记录；原子保存，保留最新 200 条，任何失败都静默降级。 */
export function recordForceHistory(stateDir: string, sharedId: string, entry: ForceHistoryEntry): void {
  try {
    if (!stateDir || !sharedId) return;
    const clean = sanitize(entry);
    if (!clean) return;
    const path = historyFile(stateDir, sharedId);
    const dir = join(stateDir, dirName);
    mkdirSync(dir, { recursive: true });
    const rows = readRows(path);
    if (clean.decisionId) {
      // 同一裁决的回执归并到同一条历史，更新最新状态而非追加。
      const index = rows.findIndex(row => row.decisionId === clean.decisionId);
      if (index >= 0) rows[index] = clean;
      else rows.push(clean);
    } else {
      const duplicate = rows.some(
        row =>
          row.at === clean.at &&
          row.device === clean.device &&
          row.direction === clean.direction &&
          row.result === clean.result &&
          row.backup === clean.backup,
      );
      if (duplicate) return;
      rows.push(clean);
    }
    rows.sort((a, b) => a.at - b.at);
    const kept = rows.slice(-maxEntries);
    const temp = join(
      dir,
      `${
        sharedId
          .trim()
          .replace(/[^A-Za-z0-9_-]/g, '_')
          .slice(0, 120) || 'shared'
      }.${randomUUID()}.tmp`,
    );
    try {
      writeFileSync(temp, JSON.stringify(kept), { encoding: 'utf8', flag: 'wx', flush: true });
      renameSync(temp, path);
    } finally {
      try {
        unlinkSync(temp);
      } catch {}
    }
  } catch {
    // 历史写盘失败不得影响强制同步主流程
  }
}
