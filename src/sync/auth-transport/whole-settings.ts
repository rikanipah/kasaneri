/** 同步设置 HTTP 路由：整套 43 键快照与旧逐键增量包并存。 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { t } from '../../core/i18n';
import { ASCENDING_TODO_PRIORITY_SCALE } from '../../core/priority-queue';
import { SYNC_PRIORITY_BLOCKED } from './error-message';
import { syncJson } from './server-helpers';
import type { SyncRequest } from './sync-request';

type SyncCall = <T = unknown>(action: string, payload?: unknown) => Promise<T>;
type WholeRequest = SyncRequest & { whole?: unknown; pushOnly?: unknown };

type SettingsRoute = {
  call: SyncCall;
  req: IncomingMessage;
  res: ServerResponse;
  payload: SyncRequest;
  deviceId: string;
  priorityScale?: unknown;
  settingsChanged?: () => void;
};

export async function serveSettingsRoute({
  call,
  req,
  res,
  payload,
  deviceId,
  priorityScale,
  settingsChanged,
}: SettingsRoute) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    res.writeHead(400).end();
    return;
  }
  const request = payload as WholeRequest;
  const whole = request.whole;
  const hasWhole = whole !== undefined;
  if (hasWhole ? !whole || typeof whole !== 'object' || Array.isArray(whole) : !Array.isArray(payload.snapshots)) {
    res.writeHead(400).end();
    return;
  }
  const peerLabel =
    typeof payload.peer === 'string' && payload.peer.trim()
      ? payload.peer.trim().slice(0, 80)
      : req.socket.remoteAddress || t('未知对端');
  if (hasWhole) {
    const received = await call<{ applied?: unknown[]; conflicts?: unknown[] }>('syncSettingsReceive', {
      whole,
      peer: peerLabel,
      deviceId,
    });
    const exported = request.pushOnly === true ? null : await call('syncSettingsExport', { deviceId, complete: true });
    if (received?.applied?.length || received?.conflicts?.length) settingsChanged?.();
    syncJson(req, res, { whole: exported, received });
    return;
  }
  const deckSettings = payload.deckSettings === 1 ? 1 : undefined;
  if (deckSettings && priorityScale !== ASCENDING_TODO_PRIORITY_SCALE) {
    res.writeHead(SYNC_PRIORITY_BLOCKED).end();
    return;
  }
  const received = await call<{ applied?: unknown[]; conflicts?: unknown[] }>('syncSettingsReceive', {
    deckSettings,
    snapshots: payload.snapshots,
    peer: peerLabel,
    deviceId,
  });
  const snapshots =
    deckSettings && payload.pushOnly ? [] : await call('syncSettingsExport', { deviceId, deckSettings });
  if (received?.applied?.length || received?.conflicts?.length) settingsChanged?.();
  syncJson(req, res, { snapshots, received });
}
