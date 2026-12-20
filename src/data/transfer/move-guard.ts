/** 将移除导出绑定到源库和选中内容，在目标可恢复提交后才允许清理。 */
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, lstatSync, openSync, readSync } from 'node:fs';
import type { StatementSync } from 'node:sqlite';
import { join, resolve } from 'node:path';
import { t } from '../../core/i18n';
import { DEFAULT_SYSTEM_FOLDER_ID } from '../../core/model';
import {
  readView,
  projections,
  proofParents,
  proofAssets,
  subtree,
  proofNodes,
  proofChildren,
  type AssetReader,
  type VersionReader,
  type GenerationReader,
  type ProofReader,
} from './move-proof-reader';
import type { Repository } from '../database';
import { extractNodeAssetIds } from '../repositories';
import {
  collectAssetHashesFromNode,
  selectedDefaultLabel,
  exportSelectedCardsToDirectory as copyCards,
  type ExportCardsStageReport,
} from './export-cards';

import { selectedAnkiSources } from './anki-transfer';
import { sameSiblingEdges, selectedSystemFolders } from './relation-transfer';
import type { MergeLibraryReport } from './merge-library';
import { mergedEventId, mergedReviewState } from './review-log-transfer';

type Route = { libraryDir: string; id: string; sharedId: string };
type Source = Route & { destination?: Route };
type Proof = {
  owner: string;
  version: string;
  stage: string;
  cards: string[];
  folders: string[];
  unfiled: boolean;
  request?: string;
  destination?: string;
};
type Receipt = {
  owner: string;
  version: string;
  imported: string;
  report: MergeLibraryReport;
  adoptParameters?: boolean;
};
const localProofs = new WeakMap<string[], Proof>();
// 每个连接只记最近一次暂存的小型凭据，重启、覆盖或大附件集合一律回到完整校验。
type View = { generation: string; digest: string; assets?: string[] };
const recent = new WeakMap<ProofReader, View>();
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const conflict = (): never => {
  throw Error(t('移除导出期间资料已变化或附件不完整，原卡片未删除。请核对源库和目标。'));
};
const mismatch = (): never => {
  throw Error(
    t('上次导出的内容或核验范围已变化，无法确认能否安全移除。原卡片未删除，未重复导入。请先核对源库和目标库。'),
  );
};
const validId = (value: unknown): value is string => typeof value === 'string' && Boolean(value.trim());
const validRoute = (value: Route) => value && validId(value.libraryDir) && validId(value.id) && validId(value.sharedId);
const validHash = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

function identity(dir: string, staged = false): string {
  return digest(
    ['library.sqlite', 'history.sqlite'].map(name => {
      const file = lstatSync(join(dir, name), { bigint: true });
      if (!file.isFile()) conflict();
      const stable = [file.dev, file.ino, file.birthtimeNs];
      if (staged) stable.push(file.ctimeNs, file.mtimeNs, file.size);
      return stable.join(':');
    }),
  );
}

function checkAsset(
  root: string,
  id: string,
  path: string,
  size: number,
  buffer: Buffer,
  signatures?: Map<string, string>,
): void {
  const parts = path.split(/[\\/]/);
  if (!validHash(id) || parts.some(part => !part || part === '.' || part === '..' || part.includes(':'))) conflict();
  let parent = join(root, 'assets');
  const name = parts.pop() ?? conflict();
  for (const part of ['', ...parts]) {
    parent = join(parent, part);
    if (!lstatSync(parent).isDirectory()) conflict();
  }
  const file = join(parent, name);
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size !== size) conflict();
  const prior = stamp(file);
  const hash = createHash('sha256');
  const fd = openSync(file, 'r');
  try {
    for (let read = readSync(fd, buffer); read; read = readSync(fd, buffer)) hash.update(buffer.subarray(0, read));
    if (hash.digest('hex') !== id || stamp(file) !== prior) conflict();
    signatures?.set(file, prior);
  } finally {
    closeSync(fd);
  }
}

function version(
  db: VersionReader,
  ids: string[],
  files: string | false = db.dataDir,
  signatures?: Map<string, string>,
  view?: View,
): string {
  const selected = JSON.stringify(ids);
  const hash = createHash('sha256');
  const include = (value: unknown) => hash.update(JSON.stringify(value)).update('\n');
  const assets = new Set<string>();
  let seen = 0;
  for (const node of db.query(proofNodes).iterate(selected)) {
    seen++;
    include(node);
    collectAssetHashesFromNode(node, assets);
    for (const id of extractNodeAssetIds(
      String(node.content),
      String(node.answer),
      String(node.content_objects),
      String(node.answer_objects),
    ))
      assets.add(id);
  }
  if (seen !== ids.length) conflict();
  for (const item of db.query(proofChildren).iterate(selected, selected)) include(item);
  for (const item of db.query(proofParents).iterate(selected)) include(item);
  let extended = false;
  for (const [table, count, sql] of projections) {
    include(table);
    const bindings = Array<string>(count).fill(selected);
    for (const row of db.query(sql).iterate(...bindings)) {
      include(row);
      if (table === 'node_assets') assets.add(String(row.asset_id));
      if (
        table === 'hist.reading_log' ||
        table === 'hist.study_operations' ||
        table === 'hist.anki_review_log' ||
        table === 'card_dependency_overrides' ||
        table === 'external_links' ||
        table === 'system_cards' ||
        (table === 'reading_state' && row.last_read_at !== null)
      )
        extended = true;
    }
  }
  // 已有旧收据可能未包含这些历史或归属，不能用它确认删除相应源记录。
  if (extended) include('transferred-relations-history:1');
  for (const r of db.query(selectedSystemFolders).iterate(selected)) include(['system_folders', r]);
  for (const r of db.query(selectedAnkiSources).iterate(selected)) include(['anki_sources', r]);
  if (view && assets.size <= 128) view.assets = [...assets];
  checkAssets(db, assets, files, signatures, include);
  return hash.digest('hex');
}

function checkAssets(
  db: AssetReader,
  assets: Set<string>,
  files: string | false,
  signatures?: Map<string, string>,
  include?: (row: unknown) => void,
): void {
  if (assets.size) {
    const buffer = Buffer.allocUnsafe(128 * 1024);
    let checked = 0;
    for (const row of db.query(proofAssets).iterate(JSON.stringify([...assets]))) {
      include?.(row);
      try {
        if (files) checkAsset(files, String(row.id), String(row.relative_path), Number(row.size), buffer, signatures);
      } catch {
        conflict();
      }
      checked++;
    }
    if (checked !== assets.size) conflict();
  }
}

function members(p: Pick<Proof, 'cards' | 'folders' | 'unfiled'>): string[] {
  return [...p.cards, ...p.folders, ...(p.unfiled ? ['folder:unfiled'] : [])];
}

export function exportSelectedCardsToDirectory(
  db: ProofReader & Parameters<typeof copyCards>[0],
  ids: string[],
  to: string,
  source?: unknown,
  expectedScope?: unknown,
): ExportCardsStageReport & { move?: Proof } {
  if (source === null) return copyCards(db, ids, to);
  const route = source as Source | undefined;
  if (
    route !== undefined &&
    (!validRoute(route) ||
      resolve(route.libraryDir) !== resolve(db.dataDir) ||
      (route.destination !== undefined &&
        (!validRoute(route.destination) ||
          route.destination.id === route.id ||
          resolve(route.destination.libraryDir) === resolve(db.dataDir))))
  )
    conflict();
  const owner = identity(db.dataDir);
  const view: View = { generation: generation(db), digest: '' };
  return readView(db, () => {
    const result = copyCards(db, ids, to, expectedScope);
    const scope = {
      cards: result.exportedCardIds.slice(),
      folders: result.removableFolderIds.slice(),
      unfiled: ids.includes('folder:unfiled'),
    };
    const moved = members(scope);
    const included = new Set(moved);
    if (ids.some(id => !included.has(id))) conflict();
    const proof: Proof = {
      ...scope,
      owner,
      stage: identity(to, true),
      version: version(db, moved, to, undefined, view),
    };
    if (route?.destination) {
      const target = route.destination;
      proof.destination = resolve(target.libraryDir);
      proof.request = digest([route.id, route.sharedId, target.id, target.sharedId, [...new Set(ids)].sort()]);
    }
    view.digest = digest(proof);
    recent.set(db, view);
    localProofs.set(result.exportedCardIds, proof);
    return { ...result, move: proof };
  });
}

function readProof(input: unknown): Proof {
  const p = input as Proof;
  if (
    !p ||
    !validHash(p.owner) ||
    !validHash(p.stage) ||
    !validHash(p.version) ||
    !Array.isArray(p.cards) ||
    !p.cards.every(validId) ||
    !Array.isArray(p.folders) ||
    !p.folders.every(validId) ||
    !(p.cards.length + p.folders.length) ||
    typeof p.unfiled !== 'boolean'
  )
    conflict();
  return p;
}

function stamp(path: string): string {
  const file = lstatSync(path, { bigint: true });
  if (!file.isFile()) conflict();
  return [file.dev, file.ino, file.ctimeNs, file.mtimeNs, file.size].join(':');
}

function generation(db: GenerationReader, ownWrites = 0): string {
  const local = db.query('SELECT total_changes() AS writes').get()?.writes;
  const main = db.query('PRAGMA main.data_version').get()?.data_version;
  const history = db.query('PRAGMA hist.data_version').get()?.data_version;
  if (local == null || main == null || history == null) conflict();
  return [Number(local) - ownWrites, main, history].join(':');
}

// 先在只读视图校验大文件。事务内同时核对连接内外的写入代次及文件指纹，代次变化才重算所选行。
function prepare(db: ProofReader, proof: Proof, ownWrites = 0): () => void {
  const signatures = new Map<string, string>();
  const before = generation(db);
  if (identity(db.dataDir) !== proof.owner) conflict();
  const view = recent.get(db);
  recent.delete(db);
  if (view?.assets && view.digest === digest(proof) && generation(db, ownWrites) === view.generation) {
    checkAssets(db, new Set(view.assets), db.dataDir, signatures);
  } else if (readView(db, () => version(db, members(proof), db.dataDir, signatures)) !== proof.version) conflict();
  return () => {
    if (
      identity(db.dataDir) !== proof.owner ||
      (before !== generation(db) && version(db, members(proof), false) !== proof.version)
    )
      conflict();
    confirmFiles(signatures);
  };
}

function confirmFiles(files: Map<string, string>): void {
  for (const [path, prior] of files) {
    try {
      if (stamp(path) !== prior) conflict();
    } catch {
      conflict();
    }
  }
}

type Erase = (cards: string[], folders: string[], verify?: () => void) => { removed: number };
export function removeExportedNodes(
  db: ProofReader,
  erase: Erase,
  cards: string[],
  folders: string[],
  proof?: unknown,
  file?: unknown,
): { removed: number } {
  const input = proof === undefined ? localProofs.get(cards) : proof;
  if (input === undefined) return erase(cards, folders);
  const move = readProof(input);
  if (move.request || move.destination || digest([cards, folders]) !== digest([move.cards, move.folders])) conflict();
  const verify = prepare(db, move);
  return erase(cards, folders, () => {
    verify();
    if (file !== undefined) {
      const output = file as { path: string; stamp: string };
      if (!output || !validId(output.path) || !validId(output.stamp)) conflict();
      confirmFiles(new Map([[output.path, output.stamp]]));
    }
  });
}

function importedVersion(
  db: VersionReader & { query(sql: typeof subtree): Pick<StatementSync, 'iterate'> },
  folder: string,
  files?: Map<string, string>,
) {
  const ids = Array.from(db.query(subtree).iterate(folder), row => String(row.id));
  return { hash: version(db, ids, files ? db.dataDir : false, files), ids };
}

type MoveRecord<Key extends string, Value> = Pick<Repository, 'transaction'> & {
  getSetting(key: Key): unknown;
  setSetting(key: Key, value: Value): void;
  query(sql: 'DELETE FROM settings WHERE key=?'): { run(key: Key): void };
};
type Pending = { id: string; owner: string; target: string };
type MoveSource = ProofReader &
  Parameters<typeof selectedDefaultLabel>[0] &
  Parameters<typeof sameSiblingEdges>[0] &
  MoveRecord<`movePending:${string}`, Pending>;
type MoveTarget = GenerationReader &
  Parameters<typeof importedVersion>[0] &
  Parameters<typeof sameSiblingEdges>[2] &
  MoveRecord<`moveReceipt:${string}`, Receipt> & {
    query(sql: 'SELECT title FROM system_folders WHERE id=? AND deleted_at IS NULL'): Pick<StatementSync, 'get'>;
  };
export function mergeMovedCards(
  source: MoveSource,
  target: MoveTarget,
  erase: Erase,
  merge: (stage: string, name: string, adoptParameters?: boolean) => MergeLibraryReport,
  stage: string,
  name: string,
  input: unknown,
  adoptParameters?: boolean,
  batch?: boolean,
): MergeLibraryReport & { removed: number } {
  const proof = readProof(input);
  if (
    !validHash(proof.request) ||
    resolve(target.dataDir) !== proof.destination ||
    identity(stage, true) !== proof.stage ||
    identity(target.dataDir) === proof.owner
  )
    conflict();
  const label = batch ? undefined : selectedDefaultLabel(source, JSON.stringify(proof.cards));
  const verifyCategory = () => {
    if (
      label &&
      target.query('SELECT title FROM system_folders WHERE id=? AND deleted_at IS NULL').get(DEFAULT_SYSTEM_FOLDER_ID)
        ?.title !== label
    )
      throw Error(t('源库和目标库的默认体系文件夹名称不同，原卡片未删除。请先核对两边的分类。'));
  };
  verifyCategory();
  const pendingKey = `movePending:${proof.request}` as const;
  const targetOwner = identity(target.dataDir);
  let ownWrites = 0;
  const pending = source.transaction(() => {
    if (identity(source.dataDir) !== proof.owner) conflict();
    const existing = source.getSetting(pendingKey) as Pending | null;
    if (existing) {
      if (!validId(existing.id) || existing.owner !== proof.owner || existing.target !== targetOwner) mismatch();
      return existing;
    }
    const next = { id: randomUUID(), owner: proof.owner, target: targetOwner };
    source.setSetting(pendingKey, next);
    if (digest(source.getSetting(pendingKey)) !== digest(next)) conflict();
    // 同一次移动仅扣除上面这一行写入，触发器或任何其他写入都会使缓存失效。
    ownWrites = 1;
    return next;
  });
  const verify = prepare(source, proof, ownWrites);
  const receiptKey = `moveReceipt:${pending.id}` as const;
  const files = new Map<string, string>();
  let expected = '';
  const confirm = (prior: Receipt, stamps?: Map<string, string>) => {
    const folder = prior.report.folderId;
    const imported = importedVersion(target, folder, stamps);
    if (prior.imported !== imported.hash) mismatch();
    const valid = sameSiblingEdges(source, proof.cards, target, imported.ids, {
      digest,
      expected(row, to) {
        const from = String(row.node_id);
        const state = (raw: unknown) => mergedReviewState(String(raw), String(row.algorithm_version), from, to);
        const id = mergedEventId(folder, String(row.event_id));
        return {
          ...row,
          node_id: to,
          event_id: id,
          before_state: state(row.before_state),
          after_state: state(row.after_state),
        };
      },
    });
    if (!valid) mismatch();
  };
  const receipt = target.transaction(() => {
    verifyCategory();
    const prior = target.getSetting(receiptKey) as Receipt | null;
    if (prior) {
      // 选择变化不能生成另一笔导入，也不能沿用上次收据删除源卡。
      if (prior.adoptParameters !== adoptParameters) mismatch();
      if (prior.owner !== targetOwner || prior.version !== proof.version || !validId(prior.report?.folderId))
        mismatch();
      confirm(prior, files);
      expected = generation(target);
      return prior;
    }
    const report = merge(stage, name, adoptParameters);
    const next: Receipt = {
      ...(adoptParameters === undefined ? {} : { adoptParameters }),
      owner: targetOwner,
      version: proof.version,
      report,
      imported: importedVersion(target, report.folderId, files).hash,
    };
    target.setSetting(receiptKey, next);
    if (digest(target.getSetting(receiptKey)) !== digest(next)) conflict();
    expected = generation(target);
    return next;
  });

  // 目标收据与导入内容先一起提交。清理失败时它们都留在目标库，原请求重试只完成未提交的那一步。
  let removed: { removed: number } | undefined;
  try {
    target.transaction(() => {
      if (targetOwner !== identity(target.dataDir)) mismatch();
      if (expected !== generation(target)) {
        if (digest(target.getSetting(receiptKey)) !== digest(receipt)) mismatch();
        confirm(receipt);
      }
      confirmFiles(files);
      target.query('DELETE FROM settings WHERE key=?').run(receiptKey);
      removed = erase(proof.cards, proof.folders, () => {
        verify();
        const current = source.getSetting(pendingKey) as { id: string } | null;
        if (current?.id !== pending.id) conflict();
        source.query('DELETE FROM settings WHERE key=?').run(pendingKey);
      });
    });
  } catch (error) {
    if (!removed) throw error;
    // 目标内容已在前一事务提交；清掉收据失败不能把已完成的移动报成失败。
    console.error('[move-receipt]', error);
  }
  if (!removed) return conflict();
  return { ...receipt.report, ...removed };
}
