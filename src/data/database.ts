/** 装配存储组件，为调用方提供资料库操作门面。 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { Anchor, Asset, Material, NodeInput, NodeMetadata, Repository as Store, SaveInput } from '../core/model';
import type { StudySettings } from '../core/settings';
import { SqlCore, isTransientOpenError, sleepSync } from './connection';
import { closeTreeStorage } from '../core/tree-storage-handle';
import { flushFtsDirty } from './fts-sync';
import { hasAscendingPriorityLayout, migrateLibrary } from './migrations';
import {
  fileSnapshots,
  AssetRepository,
  CatalogRepository,
  DeckSettingsSync,
  DirectoryRepository,
  NodeRepository,
  ReadingRepository,
  SettingsRepository,
  SyncRepository,
  TrashStore,
  ZoneContainersRepository,
} from './repositories';

export { metadataColumns, nodeColumns, treeColumns, treeMetadataColumns } from './repositories';

/** 冷启动并发建库的重试预算：主进程与 Worker 可能同时初始化同一资料库。 */
const OPEN_RETRY_BUDGET_MS = 10_000;
const OPEN_RETRY_DELAY_MS = 20;

export class Repository implements Store {
  readonly ascendingTodoPriority: boolean;
  private readonly sql: SqlCore;
  readonly nodes: NodeRepository;
  readonly assets: AssetRepository;
  readonly settings: SettingsRepository;
  readonly deckSync = new DeckSettingsSync(this);
  readonly zones: ZoneContainersRepository;
  readonly catalog: CatalogRepository;
  readonly directory: DirectoryRepository;
  readonly reading: ReadingRepository;
  readonly sync: SyncRepository;
  readonly trashDir: string;
  readonly trash: TrashStore;
  readonly dataDir: string;

  constructor(source: string | SqlCore, trashDir?: string) {
    this.dataDir = typeof source === 'string' ? source : source.dataDir;
    this.trashDir = trashDir || join(this.dataDir, '..', 'trash');
    mkdirSync(this.trashDir, { recursive: true });

    const deadline = Date.now() + OPEN_RETRY_BUDGET_MS;
    for (;;) {
      let core: SqlCore | undefined;
      try {
        core = typeof source === 'string' ? new SqlCore(source) : source;
        this.sql = core;
        this.nodes = new NodeRepository(core, () => this.ascendingTodoPriority);
        this.assets = new AssetRepository(core, this.dataDir, this.trashDir);
        migrateLibrary(this);
        fileSnapshots.installSnapshots(core);
        this.ascendingTodoPriority = hasAscendingPriorityLayout(core.db);
        break;
      } catch (error) {
        // 已加锁的连接由升级入口回滚和释放，不能换连接重试。
        if (typeof source !== 'string') throw error;
        try {
          core?.close();
        } catch {
          // 连接可能已在并发建库中失效，关闭异常不影响原始错误
        }
        if (!isTransientOpenError(error) || Date.now() >= deadline) throw error;
        sleepSync(OPEN_RETRY_DELAY_MS);
      }
    }

    this.settings = new SettingsRepository(this.sql, this.deckSync);
    this.zones = new ZoneContainersRepository(this.sql);
    this.catalog = new CatalogRepository(sql => this.query(sql));
    this.directory = new DirectoryRepository(this.sql);
    this.reading = new ReadingRepository(this.sql);
    this.sync = new SyncRepository(this.sql);
    this.trash = new TrashStore(this);
  }

  get db(): DatabaseSync {
    return this.sql.db;
  }
  query(sql: string): StatementSync {
    return this.sql.query(sql);
  }
  transaction<T>(fn: () => T): T {
    return this.sql.transaction(fn);
  }
  onRollback(cleanup: () => void): void {
    this.sql.onRollback(cleanup);
  }
  flushFtsDirty(limit?: number): number {
    return flushFtsDirty(this.sql, limit);
  }
  getSetting = (key: string): unknown => this.sql.getSetting(key);
  setSetting = (key: string, value: unknown): void => this.sql.setSetting(key, value);

  localSettingsDeviceId = (preferred?: string) => this.settings.localSettingsDeviceId(preferred);
  recordSyncedSettingChanges = (prev: StudySettings, next: StudySettings, now = Date.now(), deviceId?: string) =>
    this.settings.recordSyncedSettingChanges(prev, next, now, deviceId);
  readGlobalSnapshot = (deviceId: string) => this.settings.readGlobalSnapshot(deviceId);
  exportSyncedSettings = (deviceId?: string) => this.settings.exportSyncedSettings(deviceId);
  receiveSyncedSettings = (incoming: unknown[], peer = '', deviceId?: string) =>
    this.settings.receiveSyncedSettings(incoming, peer, deviceId);
  listSettingsConflicts = () => this.settings.listSettingsConflicts();
  resolveSettingsConflict = (key: string, choice: 'local' | 'remote', now = Date.now(), deviceId?: string) =>
    this.settings.resolveSettingsConflict(key, choice, now, deviceId);

  ensureDefaultFolder = (exclude?: string) => this.nodes.ensureDefaultFolder(exclude);
  importData = (nodes: NodeInput[], origin: string) => this.nodes.importData(nodes, origin);
  children = (input: Parameters<NodeRepository['children']>[0]) => this.nodes.children(input);
  getNode = (id: string, includeDeleted = false) => this.nodes.getNode(id, includeDeleted);
  getNodeForEditor = (id: string) => this.nodes.getNodeForEditor(id);
  path = (id: string) => this.nodes.path(id);
  setAnchor = (input: Parameters<NodeRepository['setAnchor']>[0]) => this.nodes.setAnchor(input);
  pasteHighlight = (input: Parameters<NodeRepository['pasteHighlight']>[0]) => this.nodes.pasteHighlight(input);
  undoHighlightPaste = (input: Parameters<NodeRepository['undoHighlightPaste']>[0]) =>
    this.nodes.undoHighlightPaste(input);
  anchors = (id: string) => this.nodes.anchors(id);
  setDirectedHighlight = (input: Parameters<NodeRepository['setDirectedHighlight']>[0]) =>
    this.nodes.setDirectedHighlight(input);
  removeHighlight = (input: Parameters<NodeRepository['removeHighlight']>[0]) => this.nodes.removeHighlight(input);
  save = (input: SaveInput) => this.nodes.save(input);
  writeSyncedNode = (node: NodeInput, current: Material | null, restore = false) =>
    this.nodes.writeSyncedNode(node, current, restore);
  resetStudyForKindChange = (id: string) => this.nodes.resetStudyForKindChange(id);
  setNodeMetadata = (id: string, patch: NodeMetadata) => this.nodes.setNodeMetadata(id, patch);
  create = (...args: Parameters<NodeRepository['create']>) => this.nodes.create(...args);
  createImageOcclusionCard = (source: Material, title: string, content: string, anchor: Anchor) =>
    this.nodes.createImageOcclusionCard(source, title, content, anchor);
  rename = (id: string, title: string) => this.nodes.rename(id, title);
  move = (...args: Parameters<NodeRepository['move']>) => this.nodes.move(...args);
  placeSiblings = (parentId: string | null, ids: string[], peerId: string, after: boolean) =>
    this.nodes.placeSiblings(parentId, ids, peerId, after);
  undoCreation = (id: string) => this.nodes.undoCreation(id);
  search = (query: string, kind?: 'cloze' | 'material') => this.nodes.search(query, kind);
  folders = () => this.nodes.folders();
  info = (): { count: number; import: unknown; schemaVersion: number } => this.nodes.info();

  removeSyncedNode = (node: Material) => this.trash.removeSyncedNode(node);
  remove = (id: string, mode?: 'single' | 'branch') => this.trash.remove(id, mode);
  clearFolder = (id: string) => this.trash.clearFolder(id);
  removeBatch = (...args: Parameters<TrashStore['removeBatch']>) => this.trash.removeBatch(...args);
  trashGet = (id: string) => this.trash.get(id);
  fileSnapshotList = (limit?: number) => fileSnapshots.listSnapshots(this.sql, limit);
  fileSnapshotCompare = (input: fileSnapshots.Selection) => fileSnapshots.compareFileSnapshot(this.sql, input);
  fileSnapshotRestore = (input: fileSnapshots.Selection) =>
    fileSnapshots.restoreSnapshot(this.sql, input, this.save, this.assets);
  trashList = (limit?: number) => this.trash.list(limit);
  trashRestore = (id: string, guard?: Parameters<TrashStore['restore']>[1]) => this.trash.restore(id, guard);
  trashDeleteBranch: TrashStore['deleteBranch'] = (id, guard) => this.trash.deleteBranch(id, guard);
  trashPurge = (id: string) => this.trash.purge(id);
  trashCleanup = (now?: number, retentionDays?: number) => this.trash.cleanup(now, retentionDays);

  reviewDecks = () => this.directory.listReviewDecks();

  registerAsset = (asset: Asset) => this.assets.registerAsset(asset);
  getAsset = (id: string) => this.assets.getAsset(id);
  cacheCandidates = (ids: unknown) => this.assets.cacheCandidates(ids);
  assetUsage = (limit = 200) => this.assets.assetUsage(limit);
  unusedAssets = (limit = 200) => this.assets.unusedAssets(limit);
  trashUnusedAssets = () => this.assets.trashUnusedAssets();
  trashedAssets = () => this.assets.trashedAssets();
  restoreAsset = (id: string) => this.assets.restoreAsset(id);
  purgeTrashedAsset = (id: string) => this.assets.purgeTrashedAsset(id);
  close(): void {
    closeTreeStorage(this.dataDir);
    this.sql.close();
  }
}

/** 供业务层（worker / catalog / folders / study 门面 / sync 运行时）使用的领域仓储门面，物理隐藏底层 db 与裸 query。 */
export type DomainRepository = Omit<Repository, 'db' | 'query'>;
