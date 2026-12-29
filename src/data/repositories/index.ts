/** 数据层核心仓储子包：统一导出节点、锚点、附件、设置、区容器与回收站仓储。 */
export * as fileSnapshots from './file-snapshots';
export { AnchorRepository } from './anchor-repo';
export { AssetRepository, extractNodeAssetIds, syncNodeAssets } from './asset-repo';
export { CatalogRepository } from './catalog-repo';
export { DirectoryRepository, type DirectoryNodeRow } from './directory-repo';
export {
  fingerprint,
  metadataColumns,
  nodeColumns,
  NodeRepository,
  treeColumns,
  treeMetadataColumns,
} from './node-repo';
export { ReadingRepository } from './reading-repo';
export { SettingsRepository } from './settings-repo';
export { DeckSettingsSync } from './deck-settings-sync';
export { type SyncOpKind, SyncRepository } from './sync-repo';
export { TrashStore } from './trash-store';
export { ZoneContainersRepository } from './zone-containers-repo';
export { uniqueName } from './container-name';
export { uniqueReadingPointName, resolveReadingPointPatchNames } from './reading-point-names';
