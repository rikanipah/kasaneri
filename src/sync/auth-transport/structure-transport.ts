/** 整树同步 HTTP 路由：交换、冲突列表与选择裁决。 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SyncRequest } from './sync-request';
import { syncJson } from './server-helpers';

type RouteCall = <T = unknown>(action: string, payload?: unknown) => Promise<T>;

export async function handleStructureRoute(
  req: IncomingMessage,
  res: ServerResponse,
  rawPayload: SyncRequest,
  call: RouteCall,
  routeDeviceId?: string,
): Promise<boolean> {
  if (!req.url?.startsWith('/sync/structure')) return false;
  const payload = rawPayload as { peerDeviceId?: unknown; trees?: unknown; partition?: unknown; choice?: unknown };
  if (req.method !== 'POST' || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
    res.writeHead(400).end();
    return true;
  }
  if (req.url === '/sync/structure/list') {
    syncJson(req, res, await call('syncStructureConflicts'));
    return true;
  }
  if (req.url === '/sync/structure/resolve') {
    const { partition, choice } = payload;
    if (partition !== 'todo' && partition !== 'system' && partition !== 'memory') {
      res.writeHead(400).end();
      return true;
    }
    if (choice !== 'local' && choice !== 'remote') {
      res.writeHead(400).end();
      return true;
    }
    const peerDeviceId = typeof payload.peerDeviceId === 'string' ? payload.peerDeviceId : routeDeviceId || '';
    syncJson(req, res, await call('syncStructureResolve', { peerDeviceId, partition, choice }));
    return true;
  }
  if (req.url === '/sync/structure') {
    const trees = payload.trees;
    if (!trees || typeof trees !== 'object' || Array.isArray(trees)) {
      res.writeHead(400).end();
      return true;
    }
    const peerDeviceId = routeDeviceId || (typeof payload.peerDeviceId === 'string' ? payload.peerDeviceId : '');
    if (!peerDeviceId) {
      res.writeHead(400).end();
      return true;
    }
    const result = await call('syncStructureExchange', { peerDeviceId, trees });
    syncJson(req, res, result);
    return true;
  }
  res.writeHead(404).end();
  return true;
}
