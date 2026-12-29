/** 仅存放本机本代次已经核实的分叉。整库替换后不随快照迁移，不按时间决定覆盖方向。 */
import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { t } from '../core/i18n';

const file = 'recovery-forks.json';
const bad = () => Error(t('资料库完整性校验失败。'));

export type ForkPeerMeta = { peerName?: string; peerDeviceId?: string; at?: number };

function readForkRecord(
  dir: string,
  shared: string,
  local: string,
): { ids: string[]; meta: Record<string, ForkPeerMeta> } {
  const path = join(dir, file);
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return { ids: [], meta: {} };
  if (!info.isFile() || info.size > 32768) throw bad();
  const record = JSON.parse(readFileSync(path, 'utf8'));
  if (record?.shared !== shared || record.local !== local) return { ids: [], meta: {} };
  const ids = record.ids;
  if (
    !Array.isArray(ids) ||
    ids.length > 128 ||
    ids.some(id => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id) || id === local)
  )
    throw bad();
  const rawMeta = record.meta && typeof record.meta === 'object' ? (record.meta as Record<string, ForkPeerMeta>) : {};
  const meta: Record<string, ForkPeerMeta> = {};
  for (const id of ids) {
    const entry = rawMeta[id];
    if (!entry || typeof entry !== 'object') continue;
    const clean: ForkPeerMeta = {};
    if (typeof entry.peerName === 'string' && entry.peerName.trim())
      clean.peerName = entry.peerName.trim().slice(0, 80);
    if (typeof entry.peerDeviceId === 'string' && entry.peerDeviceId.trim())
      clean.peerDeviceId = entry.peerDeviceId.trim();
    if (typeof entry.at === 'number' && Number.isFinite(entry.at) && entry.at > 0) clean.at = entry.at;
    if (Object.keys(clean).length) meta[id] = clean;
  }
  return { ids, meta };
}

export function knownForks(dir: string, shared: string, local: string): string[] {
  return readForkRecord(dir, shared, local).ids;
}

export function knownForkDetails(
  dir: string,
  shared: string,
  local: string,
): Array<{ generation: string } & ForkPeerMeta> {
  const { ids, meta } = readForkRecord(dir, shared, local);
  return ids.map(generation => ({ generation, ...(meta[generation] ?? {}) }));
}

export function rememberFork(dir: string, shared: string, local: string, remote: string, info?: ForkPeerMeta) {
  const { ids, meta } = readForkRecord(dir, shared, local);
  const nextIds = ids.includes(remote) ? ids : [...ids, remote];
  if (nextIds.length > 128) throw bad();
  const prevMeta = meta[remote] ?? {};
  const mergedMeta: ForkPeerMeta = { ...prevMeta };
  if (info?.peerName?.trim()) mergedMeta.peerName = info.peerName.trim().slice(0, 80);
  if (info?.peerDeviceId?.trim()) mergedMeta.peerDeviceId = info.peerDeviceId.trim();
  if (typeof info?.at === 'number' && Number.isFinite(info.at) && info.at > 0) mergedMeta.at = info.at;
  const metaChanged = JSON.stringify(mergedMeta) !== JSON.stringify(prevMeta);
  if (nextIds.length === ids.length && !metaChanged) return;
  if (Object.keys(mergedMeta).length) meta[remote] = mergedMeta;
  const payload = Object.keys(meta).length ? { shared, local, ids: nextIds, meta } : { shared, local, ids: nextIds };
  const temp = join(dir, file + '.' + randomUUID());
  writeFileSync(temp, JSON.stringify(payload), { flag: 'wx', flush: true });
  try {
    renameSync(temp, join(dir, file));
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
}
