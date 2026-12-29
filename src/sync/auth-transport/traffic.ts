/** 统计最近五秒正常完成的同步正文吞吐量，不保留地址、请求内容或响应内容。 */
import { createHash, randomBytes } from 'node:crypto';
import type { SyncRates } from '../../core/model';

const STEP = 250;
const SECONDS = 5;
const INTERVALS = (SECONDS * 1000) / STEP;
const LIMIT = 128;
type Bucket = { tick: number; down: number; up: number };
type Series = { last: number; buckets: Bucket[] };
const series = (): Series => ({ last: -1, buckets: [] });
const amount = (n: number | null) => (n !== null && Number.isSafeInteger(n) && n >= 0 ? n : Number.NaN);

function add(target: Series, tick: number, down: number | null, up: number | null) {
  target.last = tick;
  const index = tick % (INTERVALS + 1);
  let slot = target.buckets[index];
  if (slot?.tick !== tick) target.buckets[index] = slot = { tick, down: 0, up: 0 };
  slot.down += amount(down);
  slot.up += amount(up);
}

function rate(target: Series | undefined, tick: number): SyncRates {
  let down = 0,
    up = 0,
    sampled = false;
  // 仅使用完整时间片；窗口内长度未知的方向不能伪装为零流量，无样本时不折零。
  if (target)
    for (const bucket of target.buckets) {
      if (!bucket || bucket.tick >= tick || bucket.tick < tick - INTERVALS) continue;
      sampled = true;
      down += bucket.down;
      up += bucket.up;
    }
  if (!sampled) return { down: null, up: null };
  return {
    down: Number.isSafeInteger(down) ? down / SECONDS : null,
    up: Number.isSafeInteger(up) ? up / SECONDS : null,
  };
}

export function createTrafficMeter(clock: () => number = () => performance.now()) {
  const tick = () => Math.floor(clock() / STEP);
  const total = series();
  const peers = new Map<string, Series>();
  const salt = randomBytes(16);
  const key = (id: string) => createHash('sha256').update(salt).update(id).digest('base64url');
  let cleanup: ReturnType<typeof setTimeout> | undefined;
  const expire = () => {
    const before = tick() - INTERVALS;
    for (const [id, samples] of peers) if (samples.last < before) peers.delete(id);
    cleanup = peers.size ? setTimeout(expire, SECONDS * 1000 + STEP).unref() : undefined;
  };
  function record(down: number | null, up: number | null, id?: string) {
    const now = tick();
    add(total, now, down, up);
    if (!id) return;
    const sample = peers.get(id) ?? series();
    if (sample.last !== now) {
      peers.delete(id);
      peers.set(id, sample);
      if (peers.size > LIMIT) peers.delete(peers.keys().next().value!);
    }
    add(sample, now, down, up);
    cleanup ??= setTimeout(expire, SECONDS * 1000 + STEP).unref();
  }
  return {
    record: (down: number | null, up: number | null, deviceId?: string) =>
      record(down, up, deviceId ? key(deviceId) : undefined),
    // 一个对端回合会发出多次分页和附件请求；只为这个回合计算一次匿名索引。
    sender(deviceId?: string) {
      const id = deviceId ? key(deviceId) : undefined;
      return (down: number | null, up: number | null) => record(down, up, id);
    },
    read: (id?: string) => rate(id ? peers.get(key(id)) : total, tick()),
    forget: (id: string) => peers.delete(key(id)),
  };
}
export const syncTraffic = createTrafficMeter();

const TRANSFER_PATHS = ['/sync/fetch', '/sync/push', '/sync/content/asset', '/sync/content/mobile-attachment'];
/** 握手、索引、空轮询和回执不计入传输状态与速率；仅实际正文和附件传输路径计入。 */
export function isTransferPath(path: string) {
  return TRANSFER_PATHS.includes(path);
}

/** 握手、索引、空轮询和回执不计入传输状态。请求结束即释放，不依赖速率窗口。 */
export function trackRequest(status: { transfers?: number; incomingChecks?: number }, path: string, incoming = false) {
  const transfer = isTransferPath(path);
  const key = transfer ? 'transfers' : 'incomingChecks';
  if (!transfer && !incoming) return;
  status[key] = (status[key] ?? 0) + 1;
  return () => {
    const remaining = (status[key] ?? 1) - 1;
    if (remaining) status[key] = remaining;
    else delete status[key];
  };
}
