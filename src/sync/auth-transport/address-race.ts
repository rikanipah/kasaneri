/**
 * 多地址并发竞速连接（Happy Eyeballs 策略）：
 * 一台设备常挂两条地址（局域网 + Tailscale）。以前是串行拨：先撞满一次 10 秒超时才换备用，
 * 对端换了 IP 的那段时间里每一轮都白等十几秒。现在两条同时探一下，谁先回就用谁。
 *
 * 只在「候选多于一条」时才探——单条地址探了也是它，白花一个请求。
 */
export const ADDRESS_PROBE_STAGGER_MS = 150;
export const ADDRESS_PROBE_TIMEOUT_MS = 3000;
export const ADDRESS_PROBE_BUDGET_MS = 6000;

export type AddressProbeOptions = {
  staggerMs?: number;

  probeMs?: number;

  budgetMs?: number;
  signal?: AbortSignal;
  onFailure?: (address: string, error: unknown) => void;
};

export async function firstReachable(
  probe: (address: string, signal: AbortSignal) => Promise<unknown>,
  addresses: string[],
  options: AddressProbeOptions = {},
): Promise<string | undefined> {
  if (addresses.length < 2) return undefined;
  const {
    staggerMs = ADDRESS_PROBE_STAGGER_MS,
    probeMs = ADDRESS_PROBE_TIMEOUT_MS,
    budgetMs = ADDRESS_PROBE_BUDGET_MS,
    signal,
    onFailure,
  } = options;
  const work = new AbortController();
  const budget = AbortSignal.timeout(budgetMs);
  const onAbort = () => work.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  try {
    return await new Promise<string | undefined>(resolve => {
      let pending = addresses.length;
      let settled = false;
      const finish = (value: string | undefined) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      addresses.forEach((address, index) => {
        const timer = setTimeout(() => {
          void probe(address, AbortSignal.any([work.signal, budget, AbortSignal.timeout(probeMs)])).then(
            () => finish(address),
            error => {
              onFailure?.(address, error);
              pending -= 1;
              if (pending <= 0) finish(undefined);
            },
          );
        }, index * staggerMs);
        timer.unref?.();
        timers.push(timer);
      });
    });
  } finally {
    for (const timer of timers) clearTimeout(timer);
    work.abort();
    signal?.removeEventListener('abort', onAbort);
  }
}
