/** 卡片默认视图位置恢复合同：记录离开前位置、显式锚点优先，并复用本机 settings 键而不触碰修订与排程。 */
export const CARD_VIEW_STATE_PREFIX = 'cardViewState:';
export const MAX_VIEW_POSITION = 100_000_000;

export interface StoredCardViewState {
  readonly position: number;
}

export interface CardViewStatePort {
  read(key: string): Promise<unknown>;
  write(key: string, value: unknown): Promise<void>;
}

export function cardViewStateKey(id: string): string {
  return CARD_VIEW_STATE_PREFIX + id;
}

/** 兼容数字或 { position } 结构；非法值返回 null，向上封顶避免异常超大偏移。 */
export function normalizeCardViewPosition(value: unknown): number | null {
  let raw: unknown = value;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    raw = (value as { position?: unknown }).position;
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return null;
  return Math.min(MAX_VIEW_POSITION, Math.floor(raw));
}

export function normalizeCardViewState(raw: unknown): StoredCardViewState | null {
  const position = normalizeCardViewPosition(raw);
  return position === null ? null : { position };
}

/**
 * 打开卡片时的目标位置优先级：
 * 1) 显式锚点跳转（source.ranges[0].start / start）优先；
 * 2) 上次离开前记录的本机视图位置（>0 才恢复）；
 * 3) 待办会话既有 readingPosition 兜底；返回 0 表示不滚动。
 */
export function resolveOpenViewPosition(input: {
  stored?: unknown;
  explicitAnchorFrom?: number | null;
  legacyReadingPosition?: number | null;
}): number {
  const anchor = input.explicitAnchorFrom;
  if (typeof anchor === 'number' && Number.isFinite(anchor) && anchor >= 0) {
    return Math.min(MAX_VIEW_POSITION, Math.floor(anchor));
  }
  const stored = normalizeCardViewPosition(input.stored);
  if (stored !== null && stored > 0) return stored;
  const legacy = input.legacyReadingPosition;
  if (typeof legacy === 'number' && Number.isFinite(legacy) && legacy > 0) {
    return Math.min(MAX_VIEW_POSITION, Math.floor(legacy));
  }
  return 0;
}

/** 本机视图位置存取器：写入 settings 本机键（不参与同步、不递增节点修订、不改变排程）。 */
export function createCardViewStateStore(port: CardViewStatePort) {
  const lastWritten = new Map<string, number>();
  return {
    async load(id: string): Promise<StoredCardViewState | null> {
      return normalizeCardViewState(await port.read(cardViewStateKey(id)));
    },
    async record(id: string, position: number): Promise<boolean> {
      const normalized = normalizeCardViewPosition(position);
      if (normalized === null || normalized <= 0) return false;
      if (lastWritten.get(id) === normalized) return false;
      lastWritten.set(id, normalized);
      try {
        await port.write(cardViewStateKey(id), { position: normalized });
      } catch (error) {
        lastWritten.delete(id);
        throw error;
      }
      return true;
    },
    async resolve(
      id: string,
      options: { explicitAnchorFrom?: number | null; legacyReadingPosition?: number | null } = {},
    ): Promise<number> {
      const stored = await this.load(id);
      return resolveOpenViewPosition({ stored, ...options });
    },
  };
}
