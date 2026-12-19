/** 将含文件夹层级的 Markdown 文件库直接导入至体系区（保留原文件夹结构，不处理双链）。 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { StatementSync } from 'node:sqlite';
import { parse } from 'yaml';
import { t } from '../../core/i18n';
import { createTitleAllocator } from '../../core/card';
import { splitTags } from '../../core/tags';
import { recordMemoryEvent } from '../../sync/op-reducers';
import type { Repository } from '../database';
import { ftsIndexSync } from '../fts-sync';
import { importAsset } from './import-vault';

export interface MarkdownSystemImportReport {
  sourceKey: string;
  folders: number;
  cards: number;
  skippedCards: number;
  media: number;
  missingMedia: string[];
}

const SKIP_DIRS = new Set(['node_modules', '__pycache__']);

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function parseMarkdownFile(rawText: string, fallbackTitle: string): { title: string; body: string; tags: string[] } {
  const text = rawText.replace(/^\uFEFF/, '');
  const match = text.match(/^---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m);
  let title = fallbackTitle;
  const rawTags: string[] = [];
  let body = text;
  if (match?.index === 0) {
    body = text.slice(match[0].length);
    try {
      const props = parse(match[1]) as { title?: unknown; tags?: unknown } | null;
      if (props && typeof props === 'object') {
        if (typeof props.title === 'string' && props.title.trim()) title = props.title.trim();
        if (Array.isArray(props.tags)) {
          for (const item of props.tags) if (typeof item === 'string') rawTags.push(...splitTags(item));
        } else if (typeof props.tags === 'string') {
          rawTags.push(...splitTags(props.tags.replace(/,/g, ' ')));
        }
      }
    } catch {
      // frontmatter 解析失败时保留正文原样导入，不阻断整个目录
    }
  }
  return { title: title.slice(0, 120), body: body.replace(/\r\n?/g, '\n'), tags: [...new Set(rawTags)] };
}

type MarkdownEdge = Parameters<typeof recordMemoryEvent>[1] & {
  scope: 'system_card' | 'system_folder';
  state: 'on';
};

// 限定导入所需的读写和索引动作，事务与回滚清理始终绑定同一资料库。
function bindMarkdownTarget(repository: Repository) {
  return {
    dataDir: repository.dataDir,
    transaction: repository.transaction.bind(repository),
    ensureDefaultFolder: repository.ensureDefaultFolder.bind(repository),
    asset: (source: string, copied: Set<string>) => importAsset(repository, source, copied),
    index: (nodeId: string) => ftsIndexSync(repository, nodeId, { deferBody: true }),
    record: (edge: MarkdownEdge, at: number) => recordMemoryEvent(repository, edge, at),
    existingLinks: (): Pick<StatementSync, 'all'> =>
      repository.query('SELECT external_id, node_id FROM external_links WHERE system=?'),
    lastFolder: (): Pick<StatementSync, 'get'> =>
      repository.query('SELECT COALESCE(MAX(position), 0) AS p FROM system_folders'),
    folder: (): Pick<StatementSync, 'get'> =>
      repository.query('SELECT id FROM system_folders WHERE parent_id IS ? AND title=? AND deleted_at IS NULL LIMIT 1'),
    addFolder: (): Pick<StatementSync, 'run'> =>
      repository.query(
        'INSERT OR IGNORE INTO system_folders(id,parent_id,title,position,created_at,updated_at) VALUES(?,?,?,?,?,?)',
      ),
    lastNode: (): Pick<StatementSync, 'get'> =>
      repository.query('SELECT COALESCE(MAX(position), 0) AS p FROM nodes WHERE folder_id=?'),
    lastCard: (): Pick<StatementSync, 'get'> =>
      repository.query('SELECT COALESCE(MAX(position), 0) AS p FROM system_cards'),
    addNode: (): Pick<StatementSync, 'run'> =>
      repository.query(`INSERT INTO nodes(id,parent_id,source_id,kind,title,content,answer,anchor,position,metadata,created_at,updated_at,folder_id,priority,study_ready,push_ready)
         VALUES(?,?,NULL,'material',?,?,'',NULL,?,?,?,?,?,NULL,1,0)`),
    addCard: (): Pick<StatementSync, 'run'> =>
      repository.query(
        'INSERT OR REPLACE INTO system_cards(node_id,folder_id,parent_card_id,position,updated_at) VALUES(?,?,NULL,?,?)',
      ),
    addLink: (): Pick<StatementSync, 'run'> =>
      repository.query('INSERT OR IGNORE INTO external_links(node_id,system,external_id,details) VALUES(?,?,?,?)'),
    addTag: (): Pick<StatementSync, 'run'> =>
      repository.query('INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?,?)'),
    titles: (): Pick<StatementSync, 'all'> =>
      repository.query("SELECT title FROM nodes WHERE deleted_at IS NULL AND kind<>'folder'"),
    addReading: (): Pick<StatementSync, 'run'> =>
      repository.query('INSERT OR IGNORE INTO reading_state(node_id,due_at,enabled) VALUES(?,?,0)'),
    registeredAsset: (): Pick<StatementSync, 'get'> => repository.query('SELECT 1 FROM assets WHERE relative_path=?'),
  };
}
type MarkdownTarget = ReturnType<typeof bindMarkdownTarget>;

export function importMarkdownDirectory(repository: Repository, rootPath: string): MarkdownSystemImportReport {
  return importMarkdownToSystem(bindMarkdownTarget(repository), rootPath);
}

/** 递归导入本地 Markdown 文件夹至体系区：文件夹映射 system_folders，.md 导入为提取卡（待办区归入「默认」且不开启推送）。 */
export function importMarkdownToSystem(repository: MarkdownTarget, rootPath: string): MarkdownSystemImportReport {
  const root = realpathSync(rootPath);
  if (!statSync(root).isDirectory()) throw Error(t('请选择一个有效的文件夹。'));

  const allFiles = walkFiles(root);
  const mdFiles = allFiles.filter(f => extname(f).toLowerCase() === '.md').sort((a, b) => a.localeCompare(b));
  const byName = new Map<string, string[]>();
  for (const file of allFiles) {
    const name = basename(file);
    const list = byName.get(name) || [];
    list.push(file);
    byName.set(name, list);
  }

  const rootHash = createHash('sha256').update(root).digest('hex').slice(0, 12);
  const sourceKey = `md-system:${rootHash}`;
  const copiedFiles = new Set<string>();
  const mediaCache = new Map<string, string>();
  const missingSet = new Set<string>();
  const report: MarkdownSystemImportReport = {
    sourceKey,
    folders: 0,
    cards: 0,
    skippedCards: 0,
    media: 0,
    missingMedia: [],
  };

  const resolveLocalAsset = (ref: string, mdFilePath: string): string | null => {
    const cleaned = ref.trim().split(/[?#]/)[0]!.trim();
    if (!cleaned || /^(https?:|data:|asset:|mailto:)/i.test(cleaned)) return null;
    let decoded = cleaned;
    try {
      decoded = decodeURIComponent(cleaned);
    } catch {
      // 非法百分号编码保留原路径
    }
    const candidates = [resolve(dirname(mdFilePath), decoded), resolve(root, decoded)];
    for (const candidate of candidates) {
      const rel = relative(root, candidate);
      if (isAbsolute(rel) || rel === '..' || rel.startsWith('..\\') || rel.startsWith('../')) continue;
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        const real = realpathSync(candidate);
        const realRel = relative(root, real);
        if (!isAbsolute(realRel) && realRel !== '..' && !realRel.startsWith('..\\') && !realRel.startsWith('../')) {
          return real;
        }
      }
    }
    const matches = byName.get(basename(decoded)) || [];
    return matches.length === 1 ? matches[0]! : null;
  };

  const rewriteMedia = (body: string, mdFilePath: string): string => {
    const embedAsset = (target: string, alias?: string): string | null => {
      if (extname(target).toLowerCase() === '.md') return null;
      const resolved = resolveLocalAsset(target, mdFilePath);
      if (!resolved) {
        missingSet.add(target);
        return null;
      }
      let assetId = mediaCache.get(resolved);
      if (!assetId) {
        assetId = repository.asset(resolved, copiedFiles).id;
        mediaCache.set(resolved, assetId);
      }
      return `![[asset:${assetId}${alias ? `|${alias}` : ''}]]`;
    };
    // 仅重写嵌入附件 ![[file]] 与 ![alt](path)，普通双链 [[note]] 原样保留不动
    return body
      .replace(/!\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g, (token, target: string, alias?: string) => {
        if (/^asset:/i.test(target.trim())) return token;
        return embedAsset(target, alias) ?? token;
      })
      .replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (token, alt: string, target: string) => {
        return embedAsset(target, alt || undefined) ?? token;
      });
  };

  try {
    repository.transaction(() => {
      const defaultFolderId = repository.ensureDefaultFolder();
      const now = Date.now();
      const iso = new Date(now).toISOString();
      const existing = new Map(
        repository
          .existingLinks()
          .all(sourceKey)
          .map(row => [String(row.external_id), String(row.node_id)]),
      );

      let folderPos = Number(repository.lastFolder().get()!.p) + 1;
      const folderCache = new Map<string, string>();

      const ensureSystemFolder = (relDirPath: string): string => {
        const segments = [basename(root), ...relDirPath.split('/').filter(Boolean)];
        let parentId: string | null = null;
        let key = '';
        for (const seg of segments) {
          key = key ? `${key}/${seg}` : seg;
          const cached = folderCache.get(key);
          if (cached) {
            parentId = cached;
            continue;
          }
          const existingRow: ReturnType<StatementSync['get']> = repository.folder().get(parentId, seg);
          if (existingRow?.id) {
            parentId = String(existingRow.id);
            folderCache.set(key, parentId);
            continue;
          }
          const id = `system-folder:md:${rootHash}:${createHash('sha256').update(key).digest('hex').slice(0, 12)}`;
          const pos = folderPos++;
          repository.addFolder().run(id, parentId, seg, pos, now, now);
          repository.record(
            {
              scope: 'system_folder',
              a: id,
              b: '__container__',
              state: 'on',
              payload: { title: seg, parentId, position: pos },
            },
            now,
          );
          folderCache.set(key, id);
          parentId = id;
          report.folders += 1;
        }
        return parentId!;
      };

      let nodePos = Number(repository.lastNode().get(defaultFolderId)!.p) + 1;
      let sysCardPos = Number(repository.lastCard().get()!.p) + 1;
      const insertNode = repository.addNode();
      const insertSysCard = repository.addCard();
      const insertLink = repository.addLink();
      const insertTag = repository.addTag();
      const allocateTitle = createTitleAllocator(
        (
          repository.titles().all() as Array<{
            title: string;
          }>
        ).map(row => row.title),
      );

      for (const file of mdFiles) {
        const relFile = relative(root, file).split(sep).join('/');
        const extKey = `file:${relFile}`;
        if (existing.has(extKey)) {
          report.skippedCards += 1;
          continue;
        }
        const relDir = dirname(relFile) === '.' ? '' : dirname(relFile).split(sep).join('/');
        const systemFolderId = ensureSystemFolder(relDir);
        const parsed = parseMarkdownFile(readFileSync(file, 'utf8'), basename(file, extname(file)));
        const content = rewriteMedia(parsed.body, file);
        const nodeId = `830${rootHash}${createHash('sha256').update(relFile).digest('hex').slice(0, 12)}`;

        insertNode.run(
          nodeId,
          defaultFolderId,
          allocateTitle(parsed.title),
          content,
          nodePos++,
          JSON.stringify({ markdownImport: { sourceKey, relativePath: relFile } }),
          iso,
          iso,
          defaultFolderId,
        );
        repository.index(nodeId);
        const cardPos = sysCardPos++;
        insertSysCard.run(nodeId, systemFolderId, cardPos, now);
        repository.record(
          {
            scope: 'system_card',
            a: nodeId,
            b: '__membership__',
            state: 'on',
            payload: { containerId: systemFolderId, position: cardPos },
          },
          now,
        );
        repository.addReading().run(nodeId, now);
        for (const tag of parsed.tags) insertTag.run(nodeId, tag);
        insertLink.run(nodeId, sourceKey, extKey, JSON.stringify({ relativePath: relFile }));
        report.cards += 1;
      }
    });

    report.media = mediaCache.size;
    report.missingMedia = [...missingSet];
    return report;
  } catch (error) {
    if (copiedFiles.size) {
      try {
        repository.transaction(() => {
          const registered = repository.registeredAsset();
          for (const rel of copiedFiles) {
            if (registered.get(rel)) continue;
            try {
              rmSync(join(repository.dataDir, 'assets', rel), { force: true });
            } catch {
              // 导入失败回滚阶段清理临时复制的附件，忽略缺失错误
            }
          }
        });
      } catch {
        // 附件回滚清理不掩盖原始导入异常
      }
    }
    throw error;
  }
}
