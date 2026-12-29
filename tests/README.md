# 测试索引

共 391 个单测文件，8 个辅助文件。文件数不代表测试覆盖率。

在仓库根目录安装依赖并构建后，运行 `npm test`。单独检查冲突恢复可运行 `node --test tests/recovery.test.cjs`。

运行 `npm run test:coverage` 查看加载过的构建包的 V8 函数覆盖率。未采集的包单独标明，结果不代表全仓源码覆盖率。

- [同步冲突与恢复](#同步冲突与恢复)（41）
- [同步传输与多端一致性](#同步传输与多端一致性)（25）
- [导入导出与备份](#导入导出与备份)（27）
- [模型训练与改参重排](#模型训练与改参重排)（37）
- [统计与学习日](#统计与学习日)（9）
- [复习与牌组排程](#复习与牌组排程)（25）
- [待办与优先度](#待办与优先度)（25）
- [卡片转换与留存](#卡片转换与留存)（20）
- [编辑器与锚点](#编辑器与锚点)（16）
- [目录与卡片关系](#目录与卡片关系)（13）
- [浏览与搜索](#浏览与搜索)（7）
- [存储与迁移](#存储与迁移)（25）
- [设置与启动](#设置与启动)（12）
- [工程约束与综合流程](#工程约束与综合流程)（5）
- [辅助文件](#辅助文件)（7）
- [其他回归](#其他回归)（105）

## 同步冲突与恢复

| 内容 | 文件 |
| --- | --- |
| 排程冲突重启后去重与选版 | [`recovery.test.cjs`](./recovery.test.cjs) |
| 清除记录与裁决顺序 | [`s01-clear-resolution.test.cjs`](./s01-clear-resolution.test.cjs) |
| 清除事件的签名传输 | [`s01-exchange.test.cjs`](./s01-exchange.test.cjs) |
| 后台刷新冲突数 | [`s02-background-conflict-count.test.cjs`](./s02-background-conflict-count.test.cjs) |
| 批量处理排程冲突 | [`s02-batch-schedule.test.cjs`](./s02-batch-schedule.test.cjs) |
| 冲突计数与磁盘原件核对 | [`s02-conflict-count.test.cjs`](./s02-conflict-count.test.cjs) |
| 裁决后的队列身份 | [`s02-decision-enrollment.test.cjs`](./s02-decision-enrollment.test.cjs) |
| 裁决后刷新状态 | [`s02-decision-refresh.test.cjs`](./s02-decision-refresh.test.cjs) |
| 冲突对话框进度 | [`s02-dialog-progress.test.cjs`](./s02-dialog-progress.test.cjs) |
| 检查同步历史 | [`s02-history-check.test.cjs`](./s02-history-check.test.cjs) |
| 回放同步历史 | [`s02-history-replay.test.cjs`](./s02-history-replay.test.cjs) |
| 旧版重新加入与手工选版 | [`s02-legacy-rejoin-choice.test.cjs`](./s02-legacy-rejoin-choice.test.cjs) |
| 批量识别过期冲突 | [`s02-obsolete-batch.test.cjs`](./s02-obsolete-batch.test.cjs) |
| 交换阅读点 | [`s02-point-exchange.test.cjs`](./s02-point-exchange.test.cjs) |
| 阅读点问题面板 | [`s02-point-issues-panel.test.cjs`](./s02-point-issues-panel.test.cjs) |
| 识别阅读点冲突 | [`s02-point-issues.test.cjs`](./s02-point-issues.test.cjs) |
| 保存阅读点 | [`s02-point-saves.test.cjs`](./s02-point-saves.test.cjs) |
| 传输阅读点 | [`s02-point-transport.test.cjs`](./s02-point-transport.test.cjs) |
| 撤销阅读点修改 | [`s02-point-undo.test.cjs`](./s02-point-undo.test.cjs) |
| 重新加入的事件顺序 | [`s02-rejoin-order.test.cjs`](./s02-rejoin-order.test.cjs) |
| 离线暂停与重新加入 | [`s02-review-parallel.test.cjs`](./s02-review-parallel.test.cjs) |
| 排程历史记录 | [`s02-schedule-history.test.cjs`](./s02-schedule-history.test.cjs) |
| 跨端同步待办搁置 | [`s02-todo-burial-sync.test.cjs`](./s02-todo-burial-sync.test.cjs) |
| 设备地址并发修改 | [`sync-address-race.test.cjs`](./sync-address-race.test.cjs) |
| 后台同步 | [`sync-background.test.cjs`](./sync-background.test.cjs) |
| 异常网络与乱序压力测试 | [`sync-chaos-stress.test.cjs`](./sync-chaos-stress.test.cjs) |
| 冲突处理请求校验 | [`sync-conflict-contracts.test.cjs`](./sync-conflict-contracts.test.cjs) |
| 后台计数任务生命周期 | [`sync-count-leases.test.cjs`](./sync-count-leases.test.cjs) |
| 同步错误信息 | [`sync-error.test.cjs`](./sync-error.test.cjs) |
| 按底层错误码归类 | [`sync-failure-kind.test.cjs`](./sync-failure-kind.test.cjs) |
| 同步状态指示灯 | [`sync-indicator.test.cjs`](./sync-indicator.test.cjs) |
| 多端联合同步 | [`sync-joint.test.cjs`](./sync-joint.test.cjs) |
| 加载结果过期保护 | [`sync-load-generation.test.cjs`](./sync-load-generation.test.cjs) |
| 同步概览 | [`sync-overview.test.cjs`](./sync-overview.test.cjs) |
| 同步事件归并随机测试 | [`sync-pure-reducer-fuzz.test.cjs`](./sync-pure-reducer-fuzz.test.cjs) |
| 同步请求 | [`sync-request.test.cjs`](./sync-request.test.cjs) |
| 唤醒后同步 | [`sync-wakeup.test.cjs`](./sync-wakeup.test.cjs) |
| 内容删除与冲突 | [`sync-content-delete.test.cjs`](./sync-content-delete.test.cjs) |
| 编辑版本选择 | [`sync-content-edit-choice.test.cjs`](./sync-content-edit-choice.test.cjs) |
| 多分支历史和重放 | [`sync-content-history-complex.test.cjs`](./sync-content-history-complex.test.cjs) |
| 图片删除与版本保护 | [`sync-content-image-delete.test.cjs`](./sync-content-image-delete.test.cjs) |

## 同步传输与多端一致性

| 内容 | 文件 |
| --- | --- |
| 设备配对与身份确认 | [`device-pairing.test.cjs`](./device-pairing.test.cjs) |
| 局域网发现 | [`lan-discovery.test.cjs`](./lan-discovery.test.cjs) |
| 记忆数据同步 | [`memory-sync.test.cjs`](./memory-sync.test.cjs) |
| 合库附件事务回滚 | [`merge-asset-rollback.test.cjs`](./merge-asset-rollback.test.cjs) |
| 流式合并 | [`merge-stream.test.cjs`](./merge-stream.test.cjs) |
| 同步后锚点重定位 | [`sync-anchor-remap.test.cjs`](./sync-anchor-remap.test.cjs) |
| 并行传输附件 | [`sync-asset-parallel.test.cjs`](./sync-asset-parallel.test.cjs) |
| 传输压缩 | [`sync-compress.test.cjs`](./sync-compress.test.cjs) |
| 清理内容历史 | [`sync-content-gc.test.cjs`](./sync-content-gc.test.cjs) |
| 内容网络传输 | [`sync-content-http.test.cjs`](./sync-content-http.test.cjs) |
| 内容序号 | [`sync-content-seq.test.cjs`](./sync-content-seq.test.cjs) |
| 内容版本合并 | [`sync-content-versions.test.cjs`](./sync-content-versions.test.cjs) |
| 牌组网络传输 | [`sync-deck-http.test.cjs`](./sync-deck-http.test.cjs) |
| 牌组覆盖设置 | [`sync-deck-overrides.test.cjs`](./sync-deck-overrides.test.cjs) |
| 事件索引摘要 | [`sync-event-index.test.cjs`](./sync-event-index.test.cjs) |
| 推送事件 | [`sync-event-push.test.cjs`](./sync-event-push.test.cjs) |
| 首次摘录镜像冲突 | [`sync-excerpt-mirror.test.cjs`](./sync-excerpt-mirror.test.cjs) |
| 不同资料库隔离 | [`sync-library-isolation.test.cjs`](./sync-library-isolation.test.cjs) |
| 资料库切换与同步生命周期 | [`sync-library-lifecycle.test.cjs`](./sync-library-lifecycle.test.cjs) |
| 增量操作流 | [`sync-op-stream-http.test.cjs`](./sync-op-stream-http.test.cjs) |
| 三端设置同步 | [`sync-three-settings.test.cjs`](./sync-three-settings.test.cjs) |
| 三区容器同步 | [`sync-zone-containers.test.cjs`](./sync-zone-containers.test.cjs) |
| 重复收发与两端收敛 | [`sync.test.cjs`](./sync.test.cjs) |
| 体系树分支移动 | [`system-branch-sync.test.cjs`](./system-branch-sync.test.cjs) |
| 手机附件引用与传输 | [`mobile-attachment.test.cjs`](./mobile-attachment.test.cjs) |

## 导入导出与备份

| 内容 | 文件 |
| --- | --- |
| Anki 排程导入核对 | [`anki-fsrs-audit.test.cjs`](./anki-fsrs-audit.test.cjs) |
| Anki 缺失参数与原排程 | [`anki-parameters.test.cjs`](./anki-parameters.test.cjs) |
| Anki 原笔记导入 | [`anki.test.cjs`](./anki.test.cjs) |
| 附件清理 | [`asset-cleanup.test.cjs`](./asset-cleanup.test.cjs) |
| 附件断点续传 | [`asset-resume.test.cjs`](./asset-resume.test.cjs) |
| 旧附件格式转换 | [`attachment-objects.test.cjs`](./attachment-objects.test.cjs) |
| 备份隔离 | [`backup-isolation.test.cjs`](./backup-isolation.test.cjs) |
| 移出时保护已修改原件 | [`export-move-guard.test.cjs`](./export-move-guard.test.cjs) |
| 导出子树 | [`export-subtree.test.cjs`](./export-subtree.test.cjs) |
| 参数迁移只读边界与失败回滚 | [`import-parameters.test.cjs`](./import-parameters.test.cjs) |
| 参数迁移读写权限编译检查 | [`import-parameters.typecheck.ts`](./import-parameters.typecheck.ts) |
| 直接导入 | [`import-direct.test.cjs`](./import-direct.test.cjs) |
| 导入与同步辅助接口 | [`import-sync-helper-contracts.test.cjs`](./import-sync-helper-contracts.test.cjs) |
| 复习记录迁移 | [`review-log-transfer.test.cjs`](./review-log-transfer.test.cjs) |
| 选择导入方案 | [`s03-choice.test.cjs`](./s03-choice.test.cjs) |
| 直接移动 | [`s03-direct-move.test.cjs`](./s03-direct-move.test.cjs) |
| 选择导出范围 | [`s03-export-choice.test.cjs`](./s03-export-choice.test.cjs) |
| 导出牌组参数 | [`s03-export-parameters.test.cjs`](./s03-export-parameters.test.cjs) |
| 合并参数 | [`s03-merge-parameters.test.cjs`](./s03-merge-parameters.test.cjs) |
| 新库导入参数 | [`s03-package-parameters.test.cjs`](./s03-package-parameters.test.cjs) |
| 快照一致性 | [`snapshot-consistency.test.cjs`](./snapshot-consistency.test.cjs) |
| 后台迁移历史 | [`transfer-history-worker.test.cjs`](./transfer-history-worker.test.cjs) |
| 迁移历史记录 | [`transfer-history.test.cjs`](./transfer-history.test.cjs) |
| 流式压缩包 | [`zip-stream.test.cjs`](./zip-stream.test.cjs) |
| 网页图片读取失败分类、提示与敏感信息隔离 | [`web-image-errors.test.cjs`](./web-image-errors.test.cjs) |
| 单卡快照及附件保护 | [`file-snapshot.test.cjs`](./file-snapshot.test.cjs) |
| 整库回溯与重连 | [`restore-generation.test.cjs`](./restore-generation.test.cjs) |

## 模型训练与改参重排

| 内容 | 文件 |
| --- | --- |
| Anki 训练记录筛选 | [`f03-anki-training-import.test.cjs`](./f03-anki-training-import.test.cjs) |
| 学习日与日期合法性 | [`f03-calendar.test.cjs`](./f03-calendar.test.cjs) |
| 复习历史连续性 | [`f03-history-chain.test.cjs`](./f03-history-chain.test.cjs) |
| 损坏的历史快照 | [`f03-invalid-snapshot.test.cjs`](./f03-invalid-snapshot.test.cjs) |
| 旧记录缺模型标签 | [`f03-legacy-model-tag.test.cjs`](./f03-legacy-model-tag.test.cjs) |
| 旧版 FSRS-6 权重向量 | [`f03-legacy-weights.test.cjs`](./f03-legacy-weights.test.cjs) |
| 记忆状态缺口与快轨 | [`f03-memory-gap.test.cjs`](./f03-memory-gap.test.cjs) |
| 切换模型时保留参数草稿 | [`f03-model-drafts.test.cjs`](./f03-model-drafts.test.cjs) |
| 改参重排的默认开关 | [`f06-default.test.cjs`](./f06-default.test.cjs) |
| 手工改参预览与确认 | [`f06-manual-service.test.cjs`](./f06-manual-service.test.cjs) |
| 重排预览对话框 | [`f06-preview-ui.test.cjs`](./f06-preview-ui.test.cjs) |
| 重排影响范围 | [`f06-preview.test.cjs`](./f06-preview.test.cjs) |
| 后台重排请求校验 | [`f06-worker.test.cjs`](./f06-worker.test.cjs) |
| 模型最低建议留存率 | [`f08-minimum-model.test.cjs`](./f08-minimum-model.test.cjs) |
| 后台最低留存率计算 | [`f08-minimum-worker.test.cjs`](./f08-minimum-worker.test.cjs) |
| 工作量估算界面 | [`f08-workload-ui.test.cjs`](./f08-workload-ui.test.cjs) |
| 未来复习工作量 | [`f08-workload.test.cjs`](./f08-workload.test.cjs) |
| 识别训练样本变化 | [`f16-fingerprint.test.cjs`](./f16-fingerprint.test.cjs) |
| 中断后恢复训练 | [`f16-resume.test.cjs`](./f16-resume.test.cjs) |
| 训练状态界面 | [`f16-ui.test.cjs`](./f16-ui.test.cjs) |
| 训练草稿 | [`f17-draft.test.cjs`](./f17-draft.test.cjs) |
| 虚拟牌组训练 | [`f17-virtual.test.cjs`](./f17-virtual.test.cjs) |
| 空草稿 | [`f18-empty-draft.test.cjs`](./f18-empty-draft.test.cjs) |
| 分组计划与原子回滚 | [`f18-plan.test.cjs`](./f18-plan.test.cjs) |
| 批量优化界面 | [`f18-ui.test.cjs`](./f18-ui.test.cjs) |
| 后台批量优化 | [`f18-worker.test.cjs`](./f18-worker.test.cjs) |
| 跨日负载均衡 | [`f19-balance.test.cjs`](./f19-balance.test.cjs) |
| 分页筛选重排候选 | [`f19-query.test.cjs`](./f19-query.test.cjs) |
| 训练范围健康检查 | [`fsrs-f02-scope-health.test.cjs`](./fsrs-f02-scope-health.test.cjs) |
| 复习设置对比 | [`fsrs-review-settings-comparison.test.cjs`](./fsrs-review-settings-comparison.test.cjs) |
| 同样本训练比较 | [`fsrs-same-training-comparison.test.cjs`](./fsrs-same-training-comparison.test.cjs) |
| 训练顺序与卡片编号 | [`fsrs-training-id.test.cjs`](./fsrs-training-id.test.cjs) |
| Anki 训练边界 | [`anki-boundary135.test.cjs`](./anki-boundary135.test.cjs) |
| FSRS-6 单精度对照 | [`anki-fsrs6-f32.test.cjs`](./anki-fsrs6-f32.test.cjs) |
| Anki 历史回放 | [`anki-history-replay.test.cjs`](./anki-history-replay.test.cjs) |
| 训练上下文与重放 | [`anki-training-context.test.cjs`](./anki-training-context.test.cjs) |
| 训练日期与学习日 | [`anki-training-day.test.cjs`](./anki-training-day.test.cjs) |

## 统计与学习日

| 内容 | 文件 |
| --- | --- |
| 单卡记忆曲线 | [`f20-card-curve.test.cjs`](./f20-card-curve.test.cjs) |
| 统计日历 | [`f21-calendar.test.cjs`](./f21-calendar.test.cjs) |
| 统计分布 | [`f21-distribution.test.cjs`](./f21-distribution.test.cjs) |
| 统计比例 | [`f21-ratios.test.cjs`](./f21-ratios.test.cjs) |
| 复习指标 | [`p3-review-metrics.test.cjs`](./p3-review-metrics.test.cjs) |
| Anki 统计口径 | [`statistics-anki.test.cjs`](./statistics-anki.test.cjs) |
| 日历跨日 | [`statistics-calendar-rollover.test.cjs`](./statistics-calendar-rollover.test.cjs) |
| 本地学习日切换 | [`statistics-study-day.test.cjs`](./statistics-study-day.test.cjs) |
| 夏令时与学习日 | [`study-day.test.cjs`](./study-day.test.cjs) |

## 复习与牌组排程

| 内容 | 文件 |
| --- | --- |
| 检测卡资格 | [`cloze-eligibility.test.cjs`](./cloze-eligibility.test.cjs) |
| 牌组参数继承 | [`deck-inherit.test.cjs`](./deck-inherit.test.cjs) |
| 牌组参数设置 | [`deck-params.test.cjs`](./deck-params.test.cjs) |
| 牌组目录 | [`decks-directory.test.cjs`](./decks-directory.test.cjs) |
| 排程截止时间 | [`fsrs-cutoff.test.cjs`](./fsrs-cutoff.test.cjs) |
| 小数间隔抽取 | [`fsrs-decimal-draw.test.cjs`](./fsrs-decimal-draw.test.cjs) |
| 简单评分间隔扰动 | [`fsrs-easy-fuzz.test.cjs`](./fsrs-easy-fuzz.test.cjs) |
| 简单评分毕业 | [`fsrs-easy-graduation.test.cjs`](./fsrs-easy-graduation.test.cjs) |
| 内置 FSRS | [`fsrs-embedded.test.cjs`](./fsrs-embedded.test.cjs) |
| 排程增强规则 | [`fsrs-enhancements.test.cjs`](./fsrs-enhancements.test.cjs) |
| 困难评分日期窗口 | [`fsrs-hard-window.test.cjs`](./fsrs-hard-window.test.cjs) |
| 加入复习及难记卡身份 | [`r01-enroll-identity-leech.test.cjs`](./r01-enroll-identity-leech.test.cjs) |
| 搁置归属 | [`r02-bury-ownership.test.cjs`](./r02-bury-ownership.test.cjs) |
| 难记卡恢复 | [`r02-leech-resume.test.cjs`](./r02-leech-resume.test.cjs) |
| 先修、搁置与难记卡 | [`r02-prereq-bury-leech.test.cjs`](./r02-prereq-bury-leech.test.cjs) |
| 完整与部分短期复习 | [`r02-whole-short-term.test.cjs`](./r02-whole-short-term.test.cjs) |
| 复习浏览器分页 | [`review-browser-pagination.test.cjs`](./review-browser-pagination.test.cjs) |
| 牌组配置读取 | [`review-deck-profiles.test.cjs`](./review-deck-profiles.test.cjs) |
| 搁置计数 | [`study-bury-counts.test.cjs`](./study-bury-counts.test.cjs) |
| 清除后的复习重放 | [`study-clear-replay.test.cjs`](./study-clear-replay.test.cjs) |
| 复习请求校验 | [`study-contracts.test.cjs`](./study-contracts.test.cjs) |
| 复习配额与牌组 | [`study-review-decks.test.cjs`](./study-review-decks.test.cjs) |
| 学习与评分流程 | [`study.test.cjs`](./study.test.cjs) |
| 间隔分离和负载均衡 | [`t00-f05-interval-separation-load-balancer.test.cjs`](./t00-f05-interval-separation-load-balancer.test.cjs) |
| 重学时轻松评价间隔 | [`fsrs-relearning-easy.test.cjs`](./fsrs-relearning-easy.test.cjs) |

## 待办与优先度

| 内容 | 文件 |
| --- | --- |
| 优先度换档与乱序回放 | [`d02-adjustment.test.cjs`](./d02-adjustment.test.cjs) |
| 旧库优先度映射 | [`d02-priority-v48.test.cjs`](./d02-priority-v48.test.cjs) |
| 待办统计 | [`f22-todo.test.cjs`](./f22-todo.test.cjs) |
| 优先队列 | [`priority-queue.test.cjs`](./priority-queue.test.cjs) |
| 批量重置与整批撤销 | [`r05-batch-todo-reset.test.cjs`](./r05-batch-todo-reset.test.cjs) |
| 四类历史账本对账 | [`r05-ledger-reset-clear.test.cjs`](./r05-ledger-reset-clear.test.cjs) |
| 优先度操作历史 | [`r05-priority-history.test.cjs`](./r05-priority-history.test.cjs) |
| 优先度跨端同步 | [`r05-priority-sync.test.cjs`](./r05-priority-sync.test.cjs) |
| 重置与算法清除的范围 | [`r05-reset-scope.test.cjs`](./r05-reset-scope.test.cjs) |
| 待办搁置边界 | [`reading-buried-boundary.test.cjs`](./reading-buried-boundary.test.cjs) |
| 待办计数 | [`reading-counts.test.cjs`](./reading-counts.test.cjs) |
| 首次待办排程 | [`reading-initial.test.cjs`](./reading-initial.test.cjs) |
| 跨队列处理 | [`t01-cross-queue.test.cjs`](./t01-cross-queue.test.cjs) |
| 调整待办天数 | [`t02-adjusted-days.test.cjs`](./t02-adjusted-days.test.cjs) |
| 首次摘录 | [`t02-first-excerpt.test.cjs`](./t02-first-excerpt.test.cjs) |
| 待办界面与会话联动 | [`t02-ui-session-wiring.test.cjs`](./t02-ui-session-wiring.test.cjs) |
| 每日推送配额去重 | [`t03-daily-push-quota-dedup.test.cjs`](./t03-daily-push-quota-dedup.test.cjs) |
| 重开后配额 | [`t03-quota-reopen.test.cjs`](./t03-quota-reopen.test.cjs) |
| 目录树操作 | [`t03-tree-action.test.cjs`](./t03-tree-action.test.cjs) |
| 目录树界面 | [`t03-tree-ui.test.cjs`](./t03-tree-ui.test.cjs) |
| 后台处理待办搁置菜单 | [`todo-burial-menu-worker.test.cjs`](./todo-burial-menu-worker.test.cjs) |
| 待办搁置菜单 | [`todo-burial-menu.test.cjs`](./todo-burial-menu.test.cjs) |
| 待办搁置 | [`todo-burial.test.cjs`](./todo-burial.test.cjs) |
| 待办开始状态同步 | [`todo-start-sync.test.cjs`](./todo-start-sync.test.cjs) |
| 待办队列尾部扫描 | [`reading-tail-scan.test.cjs`](./reading-tail-scan.test.cjs) |

## 卡片转换与留存

| 内容 | 文件 |
| --- | --- |
| 空白卡类型 | [`blank-kind.test.cjs`](./blank-kind.test.cjs) |
| 移动前保存 | [`card-move-save.test.cjs`](./card-move-save.test.cjs) |
| 卡片父子关系 | [`card-parent.test.cjs`](./card-parent.test.cjs) |
| 按实际状态检索 | [`d03-catalog.test.cjs`](./d03-catalog.test.cjs) |
| 空白卡命名 | [`d03-names.test.cjs`](./d03-names.test.cjs) |
| 旧版停推状态迁移 | [`d04-migration.test.cjs`](./d04-migration.test.cjs) |
| 留存后恢复身份 | [`d04-restore.test.cjs`](./d04-restore.test.cjs) |
| 节点写入校验及日记创建与复用 | [`node-write-contracts.test.cjs`](./node-write-contracts.test.cjs) |
| 已完成卡转检测卡 | [`r03-completed-cloze.test.cjs`](./r03-completed-cloze.test.cjs) |
| 改型与撤销同步 | [`r03-convert-origin-sync.test.cjs`](./r03-convert-origin-sync.test.cjs) |
| 检测卡改型的来源 | [`r03-convert-origin.test.cjs`](./r03-convert-origin.test.cjs) |
| 菜单与浏览器加入复习 | [`r03-enrollment-ui.test.cjs`](./r03-enrollment-ui.test.cjs) |
| 留存期间改型 | [`r03-held-origin.test.cjs`](./r03-held-origin.test.cjs) |
| 合并多段锚点与撤销 | [`r03-merge-anchors.test.cjs`](./r03-merge-anchors.test.cjs) |
| 先修降级与合并 | [`r03-prereq-downgrade-and-merge.test.cjs`](./r03-prereq-downgrade-and-merge.test.cjs) |
| 浏览器留存操作 | [`r04-browser-retention.test.cjs`](./r04-browser-retention.test.cjs) |
| 留存状态与队列可见性 | [`r04-hold-visibility.test.cjs`](./r04-hold-visibility.test.cjs) |
| 搜索状态筛选 | [`r04-search-states.test.cjs`](./r04-search-states.test.cjs) |
| 系统标签与普通标签 | [`r04-tag-search.test.cjs`](./r04-tag-search.test.cjs) |
| 标题长度上限 | [`title-cap.test.cjs`](./title-cap.test.cjs) |

## 编辑器与锚点

| 内容 | 文件 |
| --- | --- |
| 两套锚点算法一致性 | [`anchor-agree.test.cjs`](./anchor-agree.test.cjs) |
| 锚点写入校验 | [`anchor-contracts.test.cjs`](./anchor-contracts.test.cjs) |
| 长文多段锚点平移 | [`anchor-long-doc.test.cjs`](./anchor-long-doc.test.cjs) |
| 改文后重定位 | [`anchor-remap.test.cjs`](./anchor-remap.test.cjs) |
| 锚点版本标记 | [`anchor-stamp.test.cjs`](./anchor-stamp.test.cjs) |
| 编辑区间变换 | [`anchor-transform.test.cjs`](./anchor-transform.test.cjs) |
| 锚点基础行为 | [`anchors.test.cjs`](./anchors.test.cjs) |
| 锚点和内容版本 | [`content-anchor-version.test.cjs`](./content-anchor-version.test.cjs) |
| 内容版本 | [`content-version.test.cjs`](./content-version.test.cjs) |
| 正文写入校验 | [`content-write-contracts.test.cjs`](./content-write-contracts.test.cjs) |
| 阅读点与粘贴 | [`e02-editor-reading-point-and-paste-contract.test.cjs`](./e02-editor-reading-point-and-paste-contract.test.cjs) |
| 恢复大纲视图 | [`e02-outline-view-restore.test.cjs`](./e02-outline-view-restore.test.cjs) |
| 保存阅读点 | [`e02-reading-point-save.test.cjs`](./e02-reading-point-save.test.cjs) |
| 公式与 Markdown | [`editor-latex-markdown.test.cjs`](./editor-latex-markdown.test.cjs) |
| 图片遮挡 | [`image-occlusion.test.cjs`](./image-occlusion.test.cjs) |
| 任务列表回车与撤销 | [`editor-task-enter.test.cjs`](./editor-task-enter.test.cjs) |

## 目录与卡片关系

| 内容 | 文件 |
| --- | --- |
| 卡片先修依赖 | [`card-dependencies.test.cjs`](./card-dependencies.test.cjs) |
| 卡片关系 | [`card-relations.test.cjs`](./card-relations.test.cjs) |
| 目录查询 | [`catalog.test.cjs`](./catalog.test.cjs) |
| 同向关系处理 | [`d06-relations.test.cjs`](./d06-relations.test.cjs) |
| 图谱数据 | [`graph-data.test.cjs`](./graph-data.test.cjs) |
| 直属转关联 | [`p2-direct-to-related.test.cjs`](./p2-direct-to-related.test.cjs) |
| 待处理关系 | [`pending-relations.test.cjs`](./pending-relations.test.cjs) |
| 大量先修关系 | [`prerequisite-scale.test.cjs`](./prerequisite-scale.test.cjs) |
| 关系写入校验 | [`relation-write-contracts.test.cjs`](./relation-write-contracts.test.cjs) |
| 三区容器存储 | [`zone-containers-repo.test.cjs`](./zone-containers-repo.test.cjs) |
| 三区树投影 | [`zone-tree.test.cjs`](./zone-tree.test.cjs) |
| 三区归属与分流 | [`zone-triage.test.cjs`](./zone-triage.test.cjs) |
| 分区窗口请求 | [`zone-windows-ipc.test.cjs`](./zone-windows-ipc.test.cjs) |

## 浏览与搜索

| 内容 | 文件 |
| --- | --- |
| 浏览器排序 | [`browser-16.test.cjs`](./browser-16.test.cjs) |
| 浏览结果边界 | [`browser-bounded.test.cjs`](./browser-bounded.test.cjs) |
| 浏览器数据与选择器 | [`browser-data.test.cjs`](./browser-data.test.cjs) |
| 卡片检索 | [`card-search.test.cjs`](./card-search.test.cjs) |
| 三元组索引检索 | [`p1-trigram-search.test.cjs`](./p1-trigram-search.test.cjs) |
| 搜索语法 | [`search-syntax.test.cjs`](./search-syntax.test.cjs) |
| 标签 | [`tags.test.cjs`](./tags.test.cjs) |

## 存储与迁移

| 内容 | 文件 |
| --- | --- |
| 清除操作因果关系 | [`clear-causality.test.cjs`](./clear-causality.test.cjs) |
| 确认清除范围 | [`clear-choice-confirmation.test.cjs`](./clear-choice-confirmation.test.cjs) |
| 清除边界 | [`d01-clear-boundary.test.cjs`](./d01-clear-boundary.test.cjs) |
| 升级前备份 | [`d07-upgrade.test.cjs`](./d07-upgrade.test.cjs) |
| 数据库线程退出 | [`database-client.test.cjs`](./database-client.test.cjs) |
| 增量计数 | [`incremental-counts.test.cjs`](./incremental-counts.test.cjs) |
| 资料库管理 | [`libraries.test.cjs`](./libraries.test.cjs) |
| 资料库身份 | [`library-identity.test.cjs`](./library-identity.test.cjs) |
| 资料库共享 | [`library-sharing.test.cjs`](./library-sharing.test.cjs) |
| 切库前保存 | [`library-switch-save.test.cjs`](./library-switch-save.test.cjs) |
| 资料库迁移 | [`library-transfer.test.cjs`](./library-transfer.test.cjs) |
| 本机状态 | [`local-state.test.cjs`](./local-state.test.cjs) |
| 数据库索引升级 | [`schema-32-indexes.test.cjs`](./schema-32-indexes.test.cjs) |
| 三区初始化 | [`schema-34-zones.test.cjs`](./schema-34-zones.test.cjs) |
| 编号迁移 | [`schema-42-and-ids.test.cjs`](./schema-42-and-ids.test.cjs) |
| 总数迁移 | [`schema-43-totals.test.cjs`](./schema-43-totals.test.cjs) |
| 操作流迁移 | [`schema-44-op-stream.test.cjs`](./schema-44-op-stream.test.cjs) |
| 历史分离 | [`schema-45-history-split.test.cjs`](./schema-45-history-split.test.cjs) |
| 全文索引分离 | [`schema-46-fts-split.test.cjs`](./schema-46-fts-split.test.cjs) |
| 到期计数迁移 | [`schema-47-due-totals.test.cjs`](./schema-47-due-totals.test.cjs) |
| 跨版本迁移集成 | [`schema47-integration-cross.test.cjs`](./schema47-integration-cross.test.cjs) |
| 初始数据 | [`seed.test.cjs`](./seed.test.cjs) |
| SQL 语句缓存 | [`sqlite-statement-cache.test.cjs`](./sqlite-statement-cache.test.cjs) |
| 存储与查询 | [`storage.test.cjs`](./storage.test.cjs) |
| 回收站 | [`trash.test.cjs`](./trash.test.cjs) |

## 设置与启动

| 内容 | 文件 |
| --- | --- |
| 兼容已停用的设置值 | [`d05-settings.test.cjs`](./d05-settings.test.cjs) |
| 引导界面通信 | [`l01-onboarding-ipc.test.cjs`](./l01-onboarding-ipc.test.cjs) |
| 引导界面 | [`l01-onboarding-ui.test.cjs`](./l01-onboarding-ui.test.cjs) |
| 启动流程 | [`l01-startup.test.cjs`](./l01-startup.test.cjs) |
| 设置写入校验 | [`setting-write-contracts.test.cjs`](./setting-write-contracts.test.cjs) |
| 设置同步范围 | [`settings-sync.test.cjs`](./settings-sync.test.cjs) |
| 快捷键迁移 | [`shortcut-migration.test.cjs`](./shortcut-migration.test.cjs) |
| 快捷键作用域 | [`shortcut-scope.test.cjs`](./shortcut-scope.test.cjs) |
| 界面纯函数 | [`ui-pure-modules.test.cjs`](./ui-pure-modules.test.cjs) |
| Windows 文件校验 | [`windows-checksums.test.cjs`](./windows-checksums.test.cjs) |
| 并发开库与身份检查 | [`library-open-race.test.cjs`](./library-open-race.test.cjs) |
| 移除登记与删除资料库 | [`library-removal.test.cjs`](./library-removal.test.cjs) |

## 工程约束与综合流程

| 内容 | 文件 |
| --- | --- |
| 并发与数据库不变量 | [`bruteforce-audit.test.cjs`](./bruteforce-audit.test.cjs) |
| 常用操作路径 | [`p4-p5-hotpaths.test.cjs`](./p4-p5-hotpaths.test.cjs) |
| 子包依赖与分层限制 | [`package-contract.test.cjs`](./package-contract.test.cjs) |
| 后台任务队列 | [`worker-queue.test.cjs`](./worker-queue.test.cjs) |
| 工作流综合验证 | [`workflow.test.cjs`](./workflow.test.cjs) |

## 辅助文件

| 内容 | 文件 |
| --- | --- |
| 浏览器界面模拟 | [`browser-shell.cjs`](./browser-shell.cjs) |
| 构造复习历史 | [`seed-review-history.cjs`](./seed-review-history.cjs) |
| 联合同步测试环境 | [`sync-joint-fixture.cjs`](./sync-joint-fixture.cjs) |
| 体系树分支测试环境 | [`system-branch-fixture.cjs`](./system-branch-fixture.cjs) |
| 测试使用的存储接口 | [`storage-api.ts`](./storage-api.ts) |
| 复习接口编译期检查 | [`study-contracts.typecheck.ts`](./study-contracts.typecheck.ts) |
| 同步操作接口编译期检查 | [`sync-op-contracts.typecheck.ts`](./sync-op-contracts.typecheck.ts) |

## 其他回归

| 内容 | 文件 |
| --- | --- |
| align quota relations | [`align-quota-relations.test.cjs`](./align-quota-relations.test.cjs) |
| android force receive | [`android-force-receive.test.cjs`](./android-force-receive.test.cjs) |
| android library | [`android-library.test.cjs`](./android-library.test.cjs) |
| anki fsrs6 conformance | [`anki-fsrs6-conformance.test.cjs`](./anki-fsrs6-conformance.test.cjs) |
| anki import continuity | [`anki-import-continuity.test.cjs`](./anki-import-continuity.test.cjs) |
| archives | [`archives.test.cjs`](./archives.test.cjs) |
| asset sharded layout | [`asset-sharded-layout.test.cjs`](./asset-sharded-layout.test.cjs) |
| attached default protection | [`attached-default-protection.test.cjs`](./attached-default-protection.test.cjs) |
| backup cancel ui | [`backup-cancel-ui.test.cjs`](./backup-cancel-ui.test.cjs) |
| backup rust package | [`backup-rust-package.test.cjs`](./backup-rust-package.test.cjs) |
| browser batch cancel | [`browser-batch-cancel.test.cjs`](./browser-batch-cancel.test.cjs) |
| browser desktop align | [`browser-desktop-align.test.cjs`](./browser-desktop-align.test.cjs) |
| card tree operations | [`card-tree-operations.test.cjs`](./card-tree-operations.test.cjs) |
| container name scope | [`container-name-scope.test.cjs`](./container-name-scope.test.cjs) |
| content version core | [`content-version-core.test.cjs`](./content-version-core.test.cjs) |
| core rs domain | [`core-rs-domain.test.cjs`](./core-rs-domain.test.cjs) |
| core rs fsrs6 | [`core-rs-fsrs6.test.cjs`](./core-rs-fsrs6.test.cjs) |
| core rs storage v48 | [`core-rs-storage-v48.test.cjs`](./core-rs-storage-v48.test.cjs) |
| core rs sync | [`core-rs-sync.test.cjs`](./core-rs-sync.test.cjs) |
| deck sync object choice | [`deck-sync-object-choice.test.cjs`](./deck-sync-object-choice.test.cjs) |
| default containers | [`default-containers.test.cjs`](./default-containers.test.cjs) |
| device name dedupe | [`device-name-dedupe.test.cjs`](./device-name-dedupe.test.cjs) |
| device profile store | [`device-profile-store.test.cjs`](./device-profile-store.test.cjs) |
| directory move names | [`directory-move-names.test.cjs`](./directory-move-names.test.cjs) |
| e02 workspace save queue | [`e02-workspace-save-queue.test.cjs`](./e02-workspace-save-queue.test.cjs) |
| engineering index | [`engineering-index.test.cjs`](./engineering-index.test.cjs) |
| enrollment batch cancel | [`enrollment-batch-cancel.test.cjs`](./enrollment-batch-cancel.test.cjs) |
| enrollment rust | [`enrollment-rust.test.cjs`](./enrollment-rust.test.cjs) |
| force archive | [`force-archive.test.cjs`](./force-archive.test.cjs) |
| force first contact | [`force-first-contact.test.cjs`](./force-first-contact.test.cjs) |
| force history | [`force-history.test.cjs`](./force-history.test.cjs) |
| force offline index | [`force-offline-index.test.cjs`](./force-offline-index.test.cjs) |
| fsrs6 training control | [`fsrs6-training-control.test.cjs`](./fsrs6-training-control.test.cjs) |
| history pair | [`history-pair.test.cjs`](./history-pair.test.cjs) |
| hold todo tree | [`hold-todo-tree.test.cjs`](./hold-todo-tree.test.cjs) |
| import batches | [`import-batches.test.cjs`](./import-batches.test.cjs) |
| l45 readonly header | [`l45-readonly-header.test.cjs`](./l45-readonly-header.test.cjs) |
| later rust | [`later-rust.test.cjs`](./later-rust.test.cjs) |
| later threshold | [`later-threshold.test.cjs`](./later-threshold.test.cjs) |
| library label scope | [`library-label-scope.test.cjs`](./library-label-scope.test.cjs) |
| library management | [`library-management.test.cjs`](./library-management.test.cjs) |
| library switch recovery | [`library-switch-recovery.test.cjs`](./library-switch-recovery.test.cjs) |
| local write guard | [`local-write-guard.test.cjs`](./local-write-guard.test.cjs) |
| markdown cancel ipc | [`markdown-cancel-ipc.test.cjs`](./markdown-cancel-ipc.test.cjs) |
| markdown cancel ui | [`markdown-cancel-ui.test.cjs`](./markdown-cancel-ui.test.cjs) |
| markdown cancel worker | [`markdown-cancel-worker.test.cjs`](./markdown-cancel-worker.test.cjs) |
| move batch cancel | [`move-batch-cancel.test.cjs`](./move-batch-cancel.test.cjs) |
| naming imports | [`naming-imports.test.cjs`](./naming-imports.test.cjs) |
| naming unified | [`naming-unified.test.cjs`](./naming-unified.test.cjs) |
| platform guard | [`platform-guard.test.cjs`](./platform-guard.test.cjs) |
| reading point naming | [`reading-point-naming.test.cjs`](./reading-point-naming.test.cjs) |
| restore journal | [`restore-journal.test.cjs`](./restore-journal.test.cjs) |
| retention batch cancel | [`retention-batch-cancel.test.cjs`](./retention-batch-cancel.test.cjs) |
| review interleave rust | [`review-interleave-rust.test.cjs`](./review-interleave-rust.test.cjs) |
| scheduling audit fixes | [`scheduling-audit-fixes.test.cjs`](./scheduling-audit-fixes.test.cjs) |
| settings first receive | [`settings-first-receive.test.cjs`](./settings-first-receive.test.cjs) |
| settings snapshot worker | [`settings-snapshot-worker.test.cjs`](./settings-snapshot-worker.test.cjs) |
| settings whole snapshot | [`settings-whole-snapshot.test.cjs`](./settings-whole-snapshot.test.cjs) |
| snapshot cancel | [`snapshot-cancel.test.cjs`](./snapshot-cancel.test.cjs) |
| structure sections | [`structure-sections.test.cjs`](./structure-sections.test.cjs) |
| study files | [`study-files.test.cjs`](./study-files.test.cjs) |
| study sync parity | [`study-sync-parity.test.cjs`](./study-sync-parity.test.cjs) |
| sync adopt errors | [`sync-adopt-errors.test.cjs`](./sync-adopt-errors.test.cjs) |
| sync alignment 12 | [`sync-alignment-12.test.cjs`](./sync-alignment-12.test.cjs) |
| sync app category | [`sync-app-category.test.cjs`](./sync-app-category.test.cjs) |
| sync bootstrap paused | [`sync-bootstrap-paused.test.cjs`](./sync-bootstrap-paused.test.cjs) |
| sync branch delete | [`sync-branch-delete.test.cjs`](./sync-branch-delete.test.cjs) |
| sync conflict batch | [`sync-conflict-batch.test.cjs`](./sync-conflict-batch.test.cjs) |
| sync conflict paragraphs | [`sync-conflict-paragraphs.test.cjs`](./sync-conflict-paragraphs.test.cjs) |
| sync conflicts history | [`sync-conflicts-history.test.cjs`](./sync-conflicts-history.test.cjs) |
| sync content origin | [`sync-content-origin.test.cjs`](./sync-content-origin.test.cjs) |
| sync device profile | [`sync-device-profile.test.cjs`](./sync-device-profile.test.cjs) |
| sync event delivery | [`sync-event-delivery.test.cjs`](./sync-event-delivery.test.cjs) |
| sync exchange settings count | [`sync-exchange-settings-count.test.cjs`](./sync-exchange-settings-count.test.cjs) |
| sync force and pause | [`sync-force-and-pause.test.cjs`](./sync-force-and-pause.test.cjs) |
| sync gap protocol | [`sync-gap-protocol.test.cjs`](./sync-gap-protocol.test.cjs) |
| sync gap runtime | [`sync-gap-runtime.test.cjs`](./sync-gap-runtime.test.cjs) |
| sync gap summary ui | [`sync-gap-summary-ui.test.cjs`](./sync-gap-summary-ui.test.cjs) |
| sync large bidirectional | [`sync-large-bidirectional.test.cjs`](./sync-large-bidirectional.test.cjs) |
| sync library gap status | [`sync-library-gap-status.test.cjs`](./sync-library-gap-status.test.cjs) |
| sync object counts | [`sync-object-counts.test.cjs`](./sync-object-counts.test.cjs) |
| sync peer card history | [`sync-peer-card-history.test.cjs`](./sync-peer-card-history.test.cjs) |
| sync received ids | [`sync-received-ids.test.cjs`](./sync-received-ids.test.cjs) |
| sync renderer counts | [`sync-renderer-counts.test.cjs`](./sync-renderer-counts.test.cjs) |
| sync rust force gap | [`sync-rust-force-gap.test.cjs`](./sync-rust-force-gap.test.cjs) |
| sync settings whole | [`sync-settings-whole.test.cjs`](./sync-settings-whole.test.cjs) |
| sync stream page | [`sync-stream-page.test.cjs`](./sync-stream-page.test.cjs) |
| sync traffic connection | [`sync-traffic-connection.test.cjs`](./sync-traffic-connection.test.cjs) |
| sync tree exchange | [`sync-tree-exchange.test.cjs`](./sync-tree-exchange.test.cjs) |
| sync uncertain delivery | [`sync-uncertain-delivery.test.cjs`](./sync-uncertain-delivery.test.cjs) |
| sync worker atomic | [`sync-worker-atomic.test.cjs`](./sync-worker-atomic.test.cjs) |
| t03 active todo selection | [`t03-active-todo-selection.test.cjs`](./t03-active-todo-selection.test.cjs) |
| theme | [`theme.test.cjs`](./theme.test.cjs) |
| todo actual due | [`todo-actual-due.test.cjs`](./todo-actual-due.test.cjs) |
| todo load buckets | [`todo-load-buckets.test.cjs`](./todo-load-buckets.test.cjs) |
| trash batch cancel | [`trash-batch-cancel.test.cjs`](./trash-batch-cancel.test.cjs) |
| trash promotion rust | [`trash-promotion-rust.test.cjs`](./trash-promotion-rust.test.cjs) |
| tree exchange contract | [`tree-exchange-contract.test.cjs`](./tree-exchange-contract.test.cjs) |
| tree exchange | [`tree-exchange.test.cjs`](./tree-exchange.test.cjs) |
| tree judge | [`tree-judge.test.cjs`](./tree-judge.test.cjs) |
| tree lifecycle | [`tree-lifecycle.test.cjs`](./tree-lifecycle.test.cjs) |
| tree order contract | [`tree-order-contract.test.cjs`](./tree-order-contract.test.cjs) |
| tree order | [`tree-order.test.cjs`](./tree-order.test.cjs) |
| whole backup | [`whole-backup.test.cjs`](./whole-backup.test.cjs) |
| zone name undo | [`zone-name-undo.test.cjs`](./zone-name-undo.test.cjs) |
