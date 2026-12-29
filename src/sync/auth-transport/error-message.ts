/**
 * 同步错误的人话解释。
 *
 * 走虚拟网络/VPN 中继时，`fetch` 只抛一个 `TypeError: fetch failed`，真正的原因在
 * `error.cause` 里（undici 的 `UND_ERR_*` 或系统的 `ECONNRESET` / `EHOSTUNREACH` 等）。
 * 不把 cause 带出来，日志里永远只有一句「fetch failed」，看不出卡在哪一步。
 */

import { t } from '../../core/i18n';

export const SYNC_PRIORITY_BLOCKED = 412;
export const RESTORE_BLOCKED = 428;
export const restoreNotice = () => t('两端整库恢复记录不同，已暂停同步。请核对两端使用的快照和恢复次数。');
type FetchCause = {
  code?: string;
  errno?: string | number;
  syscall?: string;
  address?: string;
  port?: number;
  message?: string;
};

type SyncFailure = Error & { status?: number; path?: string; cause?: FetchCause };

export function fetchCauseDetail(reason: unknown): string {
  const cause = (reason as SyncFailure | undefined)?.cause;
  if (!cause || typeof cause !== 'object') return '';
  const parts: string[] = [];
  const code = cause.code ?? (cause.errno !== undefined ? String(cause.errno) : undefined);
  if (code) parts.push('code=' + code);
  if (cause.syscall) parts.push('syscall=' + cause.syscall);
  const address = cause.address ? cause.address + (cause.port ? ':' + cause.port : '') : '';
  if (address) parts.push('addr=' + address);
  if (!parts.length && cause.message) parts.push(String(cause.message).slice(0, 120));
  return parts.length ? '(' + parts.join(' ') + ')' : '';
}

export function syncErrorMessage(reason: unknown, awaiting = 0): string {
  const detail = describeFailure(reason);
  const status = (reason as SyncFailure | null)?.status;
  if (!(awaiting > 0) || (status !== undefined && status >= 400 && status < 500 && status !== 408)) return detail;
  return t('结果待核实：{0} 条事件未收到有效回执。{1}', awaiting, detail);
}

function describeFailure(reason: unknown): string {
  if (!(reason instanceof Error)) return String(reason);
  const error = reason as SyncFailure;
  const where = error.path ? ' [' + error.path + ']' : '';
  const detail = fetchCauseDetail(error);
  const code = error.cause?.code ?? '';
  if (error.status === RESTORE_BLOCKED) return restoreNotice();
  if (error.status === 401) return t('口令不一致（401），请核对两台设备的同步口令。');
  if (error.status === 408) return t('同步请求时间超出容差，请校准两端系统时间。');
  if (error.status === 409) return t('对端拒绝了重复的同步请求。');
  if (error.status === SYNC_PRIORITY_BLOCKED) return t('对端版本不一致') + ' · ' + t('已暂停');
  if (code === 'ECONNREFUSED') return t('连接被拒绝，请检查对端程序和端口。') + where + detail;
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH')
    return t('对端地址不可达，可能是网络或防火墙拦住了。') + where + detail;
  if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'UND_ERR_SOCKET')
    return t('连接被中途断开（中继常见），稍后会自动重试。') + where + detail;
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return t('地址解析失败，请检查对端地址。') + where + detail;
  if (code === 'UND_ERR_CONNECT_TIMEOUT') return t('连接超时：中继握手没完成，请检查两端网络。') + where + detail;
  if (code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT')
    return t('等待对端响应超时，对端可能正忙。') + where + detail;
  if (error.name === 'TimeoutError') return t('连接超时，请检查对端和网络。') + where + detail;
  return error.message + (detail ? ' ' + detail : '');
}
