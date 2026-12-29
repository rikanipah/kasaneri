/** 同步服务门面：导出退避策略与同步运行时创建入口。 */
export { backoffDelay, createSyncService, isTransientSyncError, runSyncWithPeer } from './runtime/index';
export { configureSyncCategory } from './auth-transport';
