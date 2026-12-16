/**
 * 受保护的 L2 小类子包注册表与架构棘轮配额（唯一来源）。
 * 规则：一旦某目录登记入 SUBPACKAGES，外部一切导入（含 import type 与动态 import）
 * 必须且只能指向该子包的 index.ts；同域子包间依赖必须存在于 allowedSiblings 白名单中。
 */
export const SUBPACKAGES = {
  'app/window-host': { allowedSiblings: [] },
  'app/ipc-host': { allowedSiblings: ['app/window-host'] },
  'app/library-host': { allowedSiblings: ['app/window-host'] },
  'core/models': { allowedSiblings: [] },
  'core/priority-queue': { allowedSiblings: ['core/models'] },
  'data/contracts': { allowedSiblings: ['data/relations', 'data/transfer'] },
  'data/repositories': { allowedSiblings: [] },
  'data/relations': { allowedSiblings: ['data/repositories'] },
  'data/transfer': { allowedSiblings: ['data/repositories'] },
  'reading/queue': { allowedSiblings: [] },
  'reading/session': { allowedSiblings: ['reading/queue'] },
  'study/store': { allowedSiblings: [] },
  'study/prerequisites': { allowedSiblings: ['study/store'] },
  'study/deck-scheduler': { allowedSiblings: ['study/store'] },
  'study/cache-bus': { allowedSiblings: ['study/store', 'study/deck-scheduler', 'study/prerequisites'] },
  'study/lifecycle': { allowedSiblings: ['study/store', 'study/deck-scheduler', 'study/cache-bus'] },
  'study/queue': { allowedSiblings: ['study/store', 'study/cache-bus', 'study/deck-scheduler'] },
  'study/analytics': {
    allowedSiblings: ['study/store', 'study/deck-scheduler', 'study/cache-bus', 'study/lifecycle', 'study/queue'],
  },
  'sync/auth-transport': {
    allowedSiblings: ['sync/content-sync', 'sync/op-reducers', 'sync/conflicts', 'sync/store'],
  },
  'sync/content-sync': { allowedSiblings: ['sync/op-reducers', 'sync/store'] },
  'sync/conflicts': { allowedSiblings: ['sync/op-reducers'] },
  'sync/op-reducers': { allowedSiblings: ['sync/store'] },
  'sync/store': { allowedSiblings: [] },
  'sync/runtime': {
    allowedSiblings: ['sync/auth-transport', 'sync/content-sync', 'sync/conflicts', 'sync/op-reducers'],
  },
  'study/review-session': {
    allowedSiblings: [
      'study/store',
      'study/deck-scheduler',
      'study/cache-bus',
      'study/lifecycle',
      'study/analytics',
      'study/queue',
    ],
  },
  'ui/primitives': { allowedSiblings: [] },
  'ui/editor': { allowedSiblings: ['ui/primitives'] },
  'ui/trees': { allowedSiblings: ['ui/editor', 'ui/primitives'] },
  'ui/statistics': { allowedSiblings: ['ui/primitives'] },
  'ui/graph': { allowedSiblings: ['ui/primitives'] },
  'ui/preferences': { allowedSiblings: ['ui/trees', 'ui/primitives'] },
  'ui/browser': { allowedSiblings: ['ui/trees', 'ui/statistics', 'ui/preferences', 'ui/primitives'] },
  'ui/workspace': {
    allowedSiblings: [
      'ui/editor',
      'ui/trees',
      'ui/browser',
      'ui/statistics',
      'ui/graph',
      'ui/preferences',
      'ui/primitives',
    ],
  },
  'worker/handlers': { allowedSiblings: [] },
};

/** 非存储层（src/data/ 与 store/ 之外）裸 SQL 配额，未登记文件默认 0，只准降不准升。 */
export const RAW_SQL_BUDGET = {};

/** 词法级 `any` / `Record<string, unknown>` 配额，未登记文件默认 0，只准降不准升。 */
export const ANY_BUDGET = {
  'src/core/build-identity.ts': 1,
  'src/data/contracts/primitives.ts': 2,
  'src/data/fts-sync.ts': 1,
  'src/sync/auth-transport/address-race.ts': 1,
  'src/sync/runtime/peer-protocol.ts': 1,
};

/** 双重断言 `as unknown as` 配额，未登记文件默认 0，只准降不准升。 */
export const DOUBLE_CAST_BUDGET = {};

export const MAX_DEPS_FIELDS = 6;
export const MAX_SUBGROUP_FIELDS = 10;

/** 存量超标 *Deps / *Context 白名单，随拆包逐步清零移除。 */
export const DEPS_WHITELIST = {};

/** 已完成收口的 L3/L4 门面文件行数上限。 */
export const FACADE_MAX_LINES = {
  'src/app/main.ts': 180,
  'src/data/database.ts': 180,
  'src/study/study.ts': 160,
  'src/sync/runtime.ts': 200,
  'src/ui/app.ts': 220,
  'src/ui/editor/reading-editor.ts': 260,
  'src/worker/worker.ts': 180,
};

/** 新建源文件行数封顶上限，防止「换皮大文件」逃逸。 */
export const NEW_FILE_MAX_LINES = 500;

/** 存量超 500 行大文件棘轮上限，只准降不准升，拆完即删。 */
export const LEGACY_LARGE_FILES = {
  'src/core/messages-en.ts': 2013,
  'src/data/migrations/migrate-v40-perf.ts': 611,
  'src/data/migrations/migrate-v7-v39.ts': 608,
};
