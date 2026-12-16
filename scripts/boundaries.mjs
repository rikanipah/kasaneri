// 分层边界表（唯一来源）。
// 用在两处：`check-boundaries.mjs`（构建时拦越界）、`code-map.mjs`（给每个目录生成「允许依赖」一行）。
// 维护方式：这是**现状棘轮**——新增跨层依赖要显式加表并写理由；收紧就先改代码再删这里。
export const ALLOWED = {
  app: null, // 装配层，不限制
  worker: null, // 后台数据服务装配层，不限制
  ui: new Set(['ui', 'core', 'content', 'features']),
  features: new Set(['features', 'core', 'ui']),
  data: new Set(['data', 'core', 'content', 'settings', 'sync']),
  core: new Set(['core', 'settings']),
  study: new Set(['study', 'core', 'content', 'folders', 'reading', 'sync']),
  sync: new Set(['sync', 'core', 'content']),
  catalog: new Set(['catalog', 'core']),
  folders: new Set(['folders', 'core', 'data']),
  reading: new Set(['reading', 'core', 'sync']),
  settings: new Set(['settings', 'core']),
  content: new Set(['content', 'core']),
};

/** 不参与检查的层。 */
export const SKIP = new Set(['vendor', 'types']);

/** 跨层但被明确允许的「具体文件」例外：加一行等于承认这条耦合。 */
export const EXCEPTIONS = [
  {
    from: 'ui',
    to: 'features',
    match: /^src\/ui\/(workspace\/(boot|card-controller|trees-controller)|preferences\/preferences)\.ts$/,
    reason: '装配：主窗口注册分区、设置窗口渲染分区',
  },
  {
    from: 'features',
    to: 'ui',
    match: /^src\/features\/((backup|trash|review-settings)\/index|sync\/(panel|conflicts|conflict-manager))\.ts$/,
    target: /^src\/ui\/preference-hint\.ts$/,
    reason: '使用提示段落的分区只依赖无状态展示件，不加载设置窗口',
  },
  {
    from: 'features',
    to: 'ui',
    match: /^src\/features\/memory\/.*$/,
    target: /^src\/ui\/trees(\/index\.ts)?$/,
    reason: '记忆树与目录树共用收展/筛选/多选控件',
  },
  {
    from: 'core',
    to: 'settings',
    match: /^src\/core\/settings\.ts$/,
    reason: 'core/settings.ts 只是转发到 src/settings/（历史入口）',
  },
  {
    from: 'folders',
    to: 'data',
    match: /^src\/folders\/directory\.ts$/,
    target: /^src\/data\/database\.ts$/,
    reason: '目录投影复用仓储列投影常量',
  },
  {
    from: 'data',
    to: 'settings',
    match: /^src\/data\/(contracts\/.*|repositories\/settings-repo)\.ts$/,
    reason: '设置仓储与契约校验复用设置同步规则',
  },
  {
    from: 'data',
    to: 'sync',
    match: /^src\/data\/contracts\/.*\.ts$/,
    reason: 'Worker 请求契约校验复用同步辅助函数',
  },
  {
    from: 'data',
    to: 'sync',
    match: /^src\/data\/.*\.ts$/,
    target: /^src\/sync\/op-reducers(\/index\.ts)?$/,
    reason: '仓储与导入写入关系/容器变更时登记 memory_events',
  },
  {
    from: 'data',
    to: 'sync',
    match: /^src\/data\/transfer\/import-anki(-package)?\.ts$/,
    target: /^src\/sync\/op-reducers(\/index\.ts)?$/,
    reason: '导入历史复习日志时登记 sync_op_stream',
  },
];
