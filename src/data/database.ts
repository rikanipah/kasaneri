/** 装配存储组件，为调用方提供资料库操作门面。 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { t } from '../core/i18n';
import { parseCardSearch, prefixClauses } from '../core/search-filter';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { migrateLibrary } from './migrations';
import { SqlCore } from './connection';
import { SettingsRepository } from './repositories/settings-repo';
import { ZoneContainersRepository } from './repositories/zone-containers-repo';
import { NodeRepository, treeMetadataColumns, fingerprint } from './repositories/node-repo';
import { TrashStore } from './trash-store';
import { AssetRepository } from './repositories/asset-repo';
import { flushFtsDirty } from './fts-sync';
import { recordMemoryEvent } from '../sync/memory-ops';
import type {
  Anchor,
  Asset,
  ChildrenPage,
  CreateInput,
  DirectedHighlightInput,
  Material,
  NodeInput,
  SaveInput,
  TreeNode,
} from '../core/model';
import type { SettingsConflict, SettingsReceiveResult, SettingsSnapshot } from '../settings/sync';
import type { StudySettings } from '../settings';

export { metadataColumns, nodeColumns, treeColumns, treeMetadataColumns } from './repositories/node-repo';

export class Repository {
  private readonly sql: SqlCore;

  private readonly nodes: NodeRepository;

  private readonly assets: AssetRepository;

  readonly settings: SettingsRepository;
  readonly zones: ZoneContainersRepository;

  readonly trashDir: string;
  private readonly trash: TrashStore;
  constructor(
    readonly dataDir: string,
    trashDir?: string,
  ) {
    this.sql = new SqlCore(dataDir);
    this.trashDir = trashDir || join(dataDir, '..', 'trash');
    mkdirSync(this.trashDir, { recursive: true });

    this.nodes = new NodeRepository(this.sql);
    this.assets = new AssetRepository(this.sql, dataDir, this.trashDir);
    try {
      migrateLibrary(this);
    } catch (error) {
      this.sql.close();
      throw error;
    }
    this.settings = new SettingsRepository(this.sql);
    this.zones = new ZoneContainersRepository(this.sql);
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
  flushFtsDirty(limit?: number): number {
    return flushFtsDirty(this.sql, limit);
  }

  getSetting(key: string): unknown {
    return this.sql.getSetting(key);
  }

  setSetting(key: string, value: unknown): void {
    this.sql.setSetting(key, value);
  }

  localSettingsDeviceId(preferred?: string): string {
    return this.settings.localSettingsDeviceId(preferred);
  }
  recordSyncedSettingChanges(
    previous: StudySettings,
    next: StudySettings,
    now = Date.now(),
    deviceId?: string,
  ): string[] {
    return this.settings.recordSyncedSettingChanges(previous, next, now, deviceId);
  }
  exportSyncedSettings(deviceId?: string): SettingsSnapshot[] {
    return this.settings.exportSyncedSettings(deviceId);
  }
  receiveSyncedSettings(incoming: unknown[], peer = '', deviceId?: string): SettingsReceiveResult {
    return this.settings.receiveSyncedSettings(incoming, peer, deviceId);
  }
  listSettingsConflicts(): SettingsConflict[] {
    return this.settings.listSettingsConflicts();
  }
  resolveSettingsConflict(
    key: string,
    choice: 'local' | 'remote',
    now = Date.now(),
    deviceId?: string,
  ): SettingsSnapshot {
    return this.settings.resolveSettingsConflict(key, choice, now, deviceId);
  }

  ensureDefaultFolder(exclude?: string): string {
    return this.nodes.ensureDefaultFolder(exclude);
  }
  renameDefaultFolder(name: string): void {
    this.nodes.renameDefaultFolder(name);
  }
  importData(nodes: NodeInput[], origin: string): number {
    return this.nodes.importData(nodes, origin);
  }
  children(input: {
    parentId?: string | null;
    cursor?: { position: number; id: string } | null;
    limit?: number;
  }): ChildrenPage {
    return this.nodes.children(input);
  }
  getNode(id: string, includeDeleted = false): Material | null {
    return this.nodes.getNode(id, includeDeleted);
  }
  getNodeForEditor(id: string): Material | null {
    return this.nodes.getNodeForEditor(id);
  }
  path(id: string): TreeNode[] {
    return this.nodes.path(id);
  }
  setAnchor(input: {
    id: string;
    from: number;
    to: number;
    sourceId?: string;
    sourceRevision?: number;
    section?: 'question' | 'answer';
    directoryScope?: 'parent' | 'child' | 'sibling';
  }): { quote: string; start: number } {
    return this.nodes.setAnchor(input);
  }
  pasteHighlight(input: Parameters<NodeRepository['pasteHighlight']>[0]) {
    return this.nodes.pasteHighlight(input);
  }
  undoHighlightPaste(input: Parameters<NodeRepository['undoHighlightPaste']>[0]) {
    return this.nodes.undoHighlightPaste(input);
  }
  anchors(id: string): { id: string; anchor: Anchor }[] {
    return this.nodes.anchors(id);
  }
  setDirectedHighlight(input: DirectedHighlightInput): { quote: string; start: number } {
    return this.nodes.setDirectedHighlight(input);
  }
  removeHighlight(input: { id: string; sourceId?: string; prerequisite?: true }): boolean {
    return this.nodes.removeHighlight(input);
  }
  save(input: SaveInput): { revision: number } {
    return this.nodes.save(input);
  }
  writeSyncedNode(node: NodeInput, current: Material | null, restore = false): void {
    this.nodes.writeSyncedNode(node, current, restore);
  }
  resetStudyForKindChange(id: string): void {
    this.nodes.resetStudyForKindChange(id);
  }
  setNodeMetadata(id: string, patch: Record<string, unknown>): Material | null {
    return this.nodes.setNodeMetadata(id, patch);
  }
  create(input: CreateInput, onCreated?: (node: Material) => void): { node: Material; undoable: boolean } {
    return this.nodes.create(input, onCreated);
  }
  createImageOcclusionCard(source: Material, title: string, content: string, anchor: Anchor): Material {
    return this.nodes.createImageOcclusionCard(source, title, content, anchor);
  }
  uniqueCardTitle(base: string, excludeId?: string): string {
    return this.nodes.uniqueCardTitle(base, excludeId);
  }

  rename(id: string, title: string): void {
    this.nodes.rename(id, title);
  }
  move(
    id: string,
    parentId: string | null,
    restore?: { expectedParentId: string | null },
    peerId?: string,
    allowCardParent = false,
  ): void {
    this.nodes.move(id, parentId, restore, peerId, allowCardParent);
  }

  placeSiblings(parentId: string | null, ids: string[], peerId: string, after: boolean) {
    return this.nodes.placeSiblings(parentId, ids, peerId, after);
  }

  removeSyncedNode(node: Material): void {
    this.trash.removeSyncedNode(node);
  }
  remove(id: string, mode?: 'single' | 'branch') {
    return this.trash.remove(id, mode);
  }

  undoCreation(id: string): { parentId: string | null; removedFromId: string | null; anchor: Anchor | null } {
    return this.transaction(() => {
      const node = this.getNode(id);
      const operation = this.query('SELECT * FROM creation_undo WHERE node_id=? AND undone_at IS NULL').get(id);
      if (!node || !operation) throw Error(t('这张卡片的创建操作已撤销。'));
      if (
        this.query('SELECT 1 FROM review_log WHERE node_id=? AND undone_at IS NULL LIMIT 1').get(id) ||
        this.query('SELECT 1 FROM reading_log WHERE node_id=? AND undone_at IS NULL LIMIT 1').get(id)
      )
        throw Error(t('卡片已有复习记录，请使用删除卡片。'));
      if (fingerprint(node.content, node.answer) !== operation.fingerprint) throw Error(t('请先撤销正文编辑。'));
      if (node.hasChildren) throw Error(t('卡片已有下级，请先处理下级卡片。'));
      const now = new Date().toISOString();
      for (const rel of this.query(
        'SELECT parent_id,child_id,kind FROM card_relations WHERE parent_id=? OR child_id=?',
      ).all(id, id) as Array<{ parent_id: string; child_id: string; kind: string }>) {
        this.query('DELETE FROM card_relations WHERE parent_id=? AND child_id=? AND kind=?').run(
          rel.parent_id,
          rel.child_id,
          rel.kind,
        );
        recordMemoryEvent(this.sql, {
          scope: 'relation',
          a: rel.parent_id,
          b: rel.child_id,
          state: 'off',
          payload: { kind: rel.kind },
        });
      }
      for (const dep of this.query(
        'SELECT prerequisite_id,dependent_id FROM card_dependency_overrides WHERE prerequisite_id=? OR dependent_id=?',
      ).all(id, id) as Array<{ prerequisite_id: string; dependent_id: string }>) {
        this.query('DELETE FROM card_dependency_overrides WHERE prerequisite_id=? AND dependent_id=?').run(
          dep.prerequisite_id,
          dep.dependent_id,
        );
        recordMemoryEvent(this.sql, {
          scope: 'prerequisite',
          a: dep.dependent_id,
          b: dep.prerequisite_id,
          state: 'off',
          payload: {},
        });
      }
      this.query('DELETE FROM system_cards WHERE node_id=?').run(id);
      this.query('UPDATE nodes SET deleted_at=? WHERE id=?').run(now, id);
      this.query('UPDATE creation_undo SET undone_at=? WHERE node_id=?').run(now, id);
      this.query('UPDATE review_cards SET enabled=0 WHERE node_id=?').run(id);
      this.query('UPDATE reading_state SET enabled=0 WHERE node_id=?').run(id);
      return {
        parentId: operation.parent_id === null ? null : String(operation.parent_id),
        removedFromId: node.parentId,
        anchor: operation.anchor ? JSON.parse(String(operation.anchor)) : null,
      };
    });
  }

  trashGet(id: string) {
    return this.trash.get(id);
  }
  trashList(limit?: number) {
    return this.trash.list(limit);
  }
  trashRestore(id: string) {
    return this.trash.restore(id);
  }
  trashPurge(id: string): void {
    this.trash.purge(id);
  }
  trashCleanup(now?: number, retentionDays?: number) {
    return this.trash.cleanup(now, retentionDays);
  }

  search(query: string, kind?: 'cloze' | 'material'): TreeNode[] {
    const parsed = parseCardSearch(query.replaceAll('\0', ''));
    if (kind) parsed.kinds = [kind];
    const keyword = parsed.text.toLowerCase();
    const limit = 40;
    const { clauses, args: filterArgs } = prefixClauses(parsed, 'n');
    if (!keyword && !clauses.length) return [];
    const toNodes = (rows: any[]) =>
      rows.map(row => ({ ...row, hasChildren: Boolean(row.hasChildren) })) as unknown as TreeNode[];
    const filter = clauses.map(clause => ' AND ' + clause).join('');

    if (!keyword)
      return toNodes(
        this.query(`SELECT ${treeMetadataColumns} FROM nodes n
      WHERE n.deleted_at IS NULL AND n.kind<>'folder'${filter}
      ORDER BY n.position,n.id LIMIT ?`).all(...filterArgs, limit),
      );
    this.flushFtsDirty();
    const terms = keyword.split(/\s+/u).filter(Boolean);
    const termsJson = JSON.stringify(terms);
    const rows = this.query(`SELECT ${treeMetadataColumns} FROM nodes n
      WHERE n.deleted_at IS NULL AND n.kind<>'folder'${filter}
        AND NOT EXISTS(SELECT 1 FROM json_each(?) WHERE instr(lower(n.title),value)=0)
      ORDER BY (lower(n.title)=?) DESC,(instr(lower(n.title),?)=1) DESC,n.position,n.id LIMIT ?`).all(
      ...filterArgs,
      termsJson,
      keyword,
      keyword,
      limit,
    );
    if (terms.length && rows.length < limit) {
      const longTerms: string[] = [],
        shortTerms: string[] = [];
      for (const term of terms) {
        if (Array.from(term).length >= 3) longTerms.push(term);
        else shortTerms.push(term);
      }
      const seenJson = JSON.stringify(rows.map(row => row.id));
      const shortExact = shortTerms.length
        ? `AND NOT EXISTS(SELECT 1 FROM json_each(?) WHERE instr(lower(n.title),value)=0 AND instr(lower(n.content),value)=0 AND instr(lower(n.answer),value)=0)`
        : '';
      if (longTerms.length) {
        const expression =
          '{title content answer} : (' +
          longTerms.map(term => '"' + term.replaceAll('"', '""') + '"').join(' AND ') +
          ')';
        const args: any[] = [expression, ...filterArgs];
        if (shortTerms.length) args.push(JSON.stringify(shortTerms));
        args.push(seenJson, limit - rows.length);
        rows.push(
          ...this.query(`SELECT ${treeMetadataColumns} FROM nodes_substrings f JOIN nodes n ON n.rowid=f.rowid
          WHERE nodes_substrings MATCH ? AND n.deleted_at IS NULL AND n.kind<>'folder'${filter}
            ${shortExact}
            AND n.id NOT IN(SELECT value FROM json_each(?)) ORDER BY n.position,n.id LIMIT ?`).all(...args),
        );
      } else {
        rows.push(
          ...this.query(`SELECT ${treeMetadataColumns} FROM nodes n
          WHERE n.deleted_at IS NULL AND n.kind<>'folder'${filter}
            ${shortExact}
            AND n.id NOT IN(SELECT value FROM json_each(?)) ORDER BY n.position,n.id LIMIT ?`).all(
            ...filterArgs,
            JSON.stringify(shortTerms),
            seenJson,
            limit - rows.length,
          ),
        );
      }
    }
    return toNodes(rows);
  }

  reviewDecks(): Array<{ id: string; title: string; parentId: string | null }> {
    return this.zones.listContainers('review').map(({ id, title, parentId }) => ({ id, title, parentId }));
  }

  folders(): Array<{ id: string; title: string; parentId: string | null }> {
    return this.query(
      "SELECT id,title,parent_id AS parentId FROM nodes WHERE kind='folder' AND deleted_at IS NULL ORDER BY position,id",
    ).all() as any;
  }

  registerAsset(asset: Asset): void {
    this.assets.registerAsset(asset);
  }
  getAsset(id: string): Asset | null {
    return this.assets.getAsset(id);
  }
  assetUsage(limit = 200) {
    return this.assets.assetUsage(limit);
  }
  unusedAssets(limit = 200) {
    return this.assets.unusedAssets(limit);
  }
  trashUnusedAssets() {
    return this.assets.trashUnusedAssets();
  }
  trashedAssets() {
    return this.assets.trashedAssets();
  }
  restoreAsset(id: string) {
    return this.assets.restoreAsset(id);
  }
  purgeTrashedAsset(id: string) {
    return this.assets.purgeTrashedAsset(id);
  }

  info(): Record<string, unknown> {
    return {
      count: this.query('SELECT count(*) AS n FROM nodes WHERE deleted_at IS NULL').get()!.n,
      import: this.getSetting('importComplete'),
      schemaVersion: Number(this.query('PRAGMA user_version').get()!.user_version),
    };
  }

  close(): void {
    this.sql.close();
  }
}
