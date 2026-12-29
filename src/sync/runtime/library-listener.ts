/** 进程只持有一条监听；库切换只替换前台目标，不挪用历史请求的上下文。 */
import { createSyncHttpServer, type SyncTarget } from '../auth-transport';
import type { ShareRoute } from '../../core/model';
import { canTransfer } from './library-sharing';
import { closeSyncServer, listenSyncServer, serverOptions } from './server-discovery';
import {
  librarySyncAllowed,
  type RuntimeState,
  type SyncDependencies,
  type SyncServer,
  type SyncVerifier,
} from './state-store';

export function createLibraryListener(
  deps: SyncDependencies,
  verify: SyncVerifier,
  background: { port: () => number | undefined; target: (route: ShareRoute) => SyncTarget | undefined },
) {
  let front: RuntimeState | undefined;
  let server: SyncServer | undefined;
  let remote = false;
  let port = 0;
  let queue = Promise.resolve();
  let shuttingDown = false;

  // 设备握手和邀请可独立于首库，库数据仍逐请求经过 canTransfer 的授权检查。全局暂停时关闭监听。
  function listening(owner: RuntimeState) {
    return (
      owner.config.enabled && !owner.deps.isGlobalPaused?.() && (!owner.deps.pauseOnOpen || librarySyncAllowed(owner))
    );
  }
  // 验签并取得库租约后才算入站在途。只等本次暂停前已受理的请求，不等待慢连接发完请求体。
  const incoming = new Map<Promise<void>, string | undefined>();
  function select(route?: ShareRoute): SyncTarget | undefined {
    const target = resolveTarget(route);
    if (!target) return;
    const sharedId = route?.sharedId ?? front?.sharedId;
    return {
      secret: target.secret,
      async open() {
        const lease = await target.open();
        if (!lease) return;
        let finish: () => void;
        const done = new Promise<void>(resolve => {
          finish = resolve;
        });
        incoming.set(done, sharedId);
        return {
          deps: lease.deps,
          release() {
            try {
              lease.release?.();
            } finally {
              incoming.delete(done);
              finish();
            }
          },
        };
      },
    };
  }
  function drain(sharedId?: string) {
    const pending: Promise<void>[] = [];
    for (const [done, id] of incoming) if (sharedId === undefined || sharedId === id) pending.push(done);
    return Promise.all(pending);
  }
  function resolveTarget(route?: ShareRoute): SyncTarget | undefined {
    if (shuttingDown) return;
    const owner = front;
    if (route && route.sharedId !== owner?.sharedId) return background.target(route);
    if (!owner || !listening(owner) || (route && !canTransfer(owner, route))) return;
    const secret = owner.passphrase;
    return {
      secret,
      open: async () => {
        if (owner !== front || owner.passphrase !== secret || !listening(owner)) return;
        return { deps: serverOptions(owner) };
      },
    };
  }

  async function apply() {
    const owner = front;
    if (!owner && !shuttingDown) return;
    const enabled = owner && listening(owner);
    const fallback = background.port();
    const extra = !shuttingDown && !!fallback;
    const shouldListen = !shuttingDown && (enabled || extra);
    const external = !!enabled || extra;
    const nextPort =
      extra && !enabled ? (server?.listening && remote ? port : fallback!) : (owner?.config.port ?? port);
    if (server && (!shouldListen || !server.listening || port !== nextPort || remote !== external)) {
      const previous = server;
      server = undefined;
      if (front) front.server = null;
      await closeSyncServer(previous);
    }
    if (!shouldListen || !owner || shuttingDown || owner !== front) return;
    if (!server) {
      server = createSyncHttpServer({
        contentSync: deps.contentSync,
        requirePriorityScale: deps.requirePriorityScale,
        getVersion: deps.getVersion,
        verify,
        select,
        onError: error => {
          if (front) front.status.error = error instanceof Error ? error.message : String(error);
          deps.writeLog('sync:listener', error);
        },
      });
      remote = external;
      port = nextPort;
      await listenSyncServer(server, port, remote);
    }
    if (owner === front) owner.server = server;
  }

  function refresh() {
    queue = queue.then(apply, apply);
    return queue;
  }
  function attach(state: RuntimeState) {
    front = state;
    shuttingDown = false;
    let first = true;
    state.bindServer = async () => {
      if (front !== state) return;
      // 切库期间沿用节点监听端口，只有显式修改连接设置才切换端口。
      if (first && server?.listening) state.config.port = port;
      first = false;
      await refresh();
    };
  }
  function detach() {
    if (front) front.server = null;
    front = undefined;
  }
  return {
    port: () => (server?.listening ? port : undefined),
    refresh,
    drain,
    attach,
    detach,
    stop() {
      shuttingDown = true;
      detach();
      return refresh();
    },
  };
}
