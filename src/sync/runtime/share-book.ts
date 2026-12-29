/** 共享授权属于设备和共享标识，不写入卡片库。终态保留，迟到的旧邀请不能重新授权。 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { t } from '../../core/i18n';
import type { LibraryEntry, LibraryRegistry, LibraryShare, ShareRoute } from '../../core/model';

export interface BackgroundClient {
  readonly ready: Promise<void>;
  readonly available: boolean;
  request<T = unknown>(action: string, payload?: unknown): Promise<T>;
  close(): Promise<void>;
}

export interface BackgroundHost {
  open: (entry: LibraryEntry, purpose?: 'conflicts') => BackgroundClient;
  idleMs?: number;
  intervalMs?: number;
}

export interface SharingHost {
  background?: BackgroundHost;
  registry: () => LibraryRegistry;
  pick: () => Promise<string | undefined>;
  create: (
    name: string,
    parent: string,
    sharedId: string,
    settings: { passphrase: string; port: number; deviceName: string },
  ) => Promise<void>;
  check: (id: string, sharedId: string) => void;
  activate?: (entry: LibraryEntry, invite: () => void) => void;
}
export type ShareMessage = ShareRoute & Pick<LibraryShare, 'name' | 'status'>;
export const uuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v);
export function stale(): never {
  throw Error(t('共享状态已改变，请刷新。'));
}
export const live = (r: LibraryShare) => r.status === 'accepted' || r.status === 'pending';
const valid = (r: LibraryShare | ShareMessage) =>
  r &&
  uuid(r.inviteId) &&
  uuid(r.sharedId) &&
  uuid(r.deviceId) &&
  typeof r.name === 'string' &&
  r.name.trim() &&
  r.name.length <= 160 &&
  ['pending', 'accepted', 'rejected', 'revoked'].includes(r.status);

export function createShareBook(dir: string, local: string, changed?: () => void) {
  const file = join(dir, 'sync-shares.json');
  let rows: LibraryShare[] = [];
  const records = new Map<string, LibraryShare>();
  const libraries = new Map<string, LibraryShare[]>();
  let queued = 0;
  function index(next: LibraryShare[]) {
    records.clear();
    libraries.clear();
    queued = 0;
    rows = next;
    for (const r of rows) {
      records.set(r.inviteId, r);
      const list = libraries.get(r.sharedId) ?? [];
      list.push(r);
      libraries.set(r.sharedId, list);
      if (r.queued) queued++;
    }
  }
  function check(next: LibraryShare[]) {
    if (next.length > 4096) throw Error(t('共享记录已达上限，请先处理待发送的邀请。'));
    const ids = new Set<string>(),
      pairs = new Set<string>();
    for (const r of next) {
      if (
        !valid(r) ||
        r.deviceId === local ||
        ids.has(r.inviteId) ||
        !['in', 'out'].includes(r.direction) ||
        typeof r.queued !== 'boolean'
      )
        stale();
      ids.add(r.inviteId);
      if (live(r)) {
        const key = r.sharedId + ':' + r.deviceId;
        if (pairs.has(key)) stale();
        pairs.add(key);
      }
    }
  }
  if (existsSync(file)) {
    try {
      if (statSync(file).size > 8 * 1024 * 1024) stale();
      const stored = JSON.parse(readFileSync(file, 'utf8')) as {
        schemaVersion: number;
        local: string;
        rows: LibraryShare[];
      };
      if (stored.schemaVersion !== 1 || stored.local !== local || !Array.isArray(stored.rows)) stale();
      check(stored.rows);
      index(stored.rows);
    } catch {
      throw Error(t('共享记录损坏，已保留原文件。'));
    }
  }
  function save(next: LibraryShare[]) {
    // 每组保留最新状态及未送达记录；额外保留近期 64 条终态以去重。
    // 不能直接删去最后一条撤销记录，否则会重新启用该库的旧连接。
    if (next.length > 64) {
      const kept = new Set<string>();
      let history = Math.max(0, 64 - Math.max(0, next.length - 4096));
      const retained: LibraryShare[] = [];
      for (let i = next.length - 1; i >= 0; i--) {
        const r = next[i],
          key = r.sharedId + ':' + r.deviceId;
        if (live(r) || r.queued || !kept.has(key) || history-- > 0) retained.push(r);
        kept.add(key);
      }
      next = retained.reverse();
    }
    check(next);
    const temp = file + '.' + process.pid + '.tmp';
    writeFileSync(temp, JSON.stringify({ schemaVersion: 1, local, rows: next }, null, 2), 'utf8');
    renameSync(temp, file);
    index(next);
    changed?.();
  }
  function replace(old: LibraryShare, status: LibraryShare['status'], queued: boolean) {
    if (records.get(old.inviteId) !== old) stale();
    if (old.status === status && old.queued === queued) return old;
    const row = { ...old, status, queued };
    save(rows.map(r => (r === old ? row : r)));
    return row;
  }
  const find = (inviteId: string) => records.get(inviteId);
  const pair = (sharedId: string, deviceId: string) =>
    libraries.get(sharedId)?.find(r => live(r) && r.deviceId === deviceId);
  function receive(m: ShareMessage) {
    if (!valid(m) || m.targetId !== local || m.deviceId === local) stale();
    const old = find(m.inviteId);
    if (old) {
      if (old.deviceId !== m.deviceId || old.sharedId !== m.sharedId) stale();
      if (!live(old)) return old;
      if (m.status === 'revoked') return replace(old, 'revoked', false);
      if (m.status === 'pending' && old.direction === 'in') return old;
      if (old.direction !== 'out' || m.status === 'pending' || (old.status === 'accepted' && m.status !== 'accepted'))
        stale();
      return replace(old, m.status, false);
    }
    // 取消有可能先于邀请到达。保留墓碑，不据此授予任何访问权。
    if (m.status !== 'pending' && m.status !== 'revoked') stale();
    if (m.status === 'pending' && pair(m.sharedId, m.deviceId)) stale();
    const row: LibraryShare = {
      inviteId: m.inviteId,
      sharedId: m.sharedId,
      deviceId: m.deviceId,
      name: m.name,
      status: m.status,
      direction: 'in',
      queued: false,
    };
    save([...rows, row]);
    return row;
  }
  return {
    list: () => rows,
    byLibrary: (id: string | undefined) => (id ? (libraries.get(id) ?? []) : []),
    queued: () => queued,
    find,
    pair,
    replace,
    receive,
    invite(sharedId: string, deviceId: string, name: string) {
      const old = pair(sharedId, deviceId);
      if (old) return old;
      const row: LibraryShare = {
        inviteId: randomUUID(),
        sharedId,
        deviceId,
        name,
        status: 'pending',
        direction: 'out',
        queued: true,
      };
      save([...rows, row]);
      return row;
    },
    removeDevice(deviceId: string) {
      if (rows.some(r => r.deviceId === deviceId && live(r)))
        save(rows.map(r => (r.deviceId === deviceId && live(r) ? { ...r, status: 'revoked', queued: true } : r)));
    },
    clearPendingIncoming() {
      const next = rows.filter(r => !(r.direction === 'in' && r.status === 'pending'));
      if (next.length !== rows.length) save(next);
    },
    requeuePendingOutgoing(deviceId?: string, names?: Map<string, string>) {
      let changedRow = false;
      const next = rows.map(r => {
        if (r.direction !== 'out' || r.status !== 'pending') return r;
        if (deviceId && r.deviceId !== deviceId) return r;
        const freshName = names?.get(r.sharedId)?.trim();
        const nextName = freshName || r.name;
        if (r.queued && r.name === nextName) return r;
        changedRow = true;
        return { ...r, name: nextName, queued: true };
      });
      if (changedRow) save(next);
    },
  };
}
