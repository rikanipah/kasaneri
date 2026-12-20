/** 在只读事务中导出体系树或 Anki 集合，共用附件路径校验。 */
import { readStoredDocument, projectDocument } from '../../core/attachment-document';
import { DatabaseSync } from 'node:sqlite';
import { basename, join, relative, sep, isAbsolute, extname, dirname } from 'node:path';
import { mkdirSync, realpathSync, copyFileSync, writeFileSync, existsSync } from 'node:fs';
import { t } from '../../core/i18n';
import { writeAnkiCollection } from './anki-collection';

type Options = { format: 'anki' | 'markdown'; memory: boolean; media: boolean; directory: string };
function component(value: string) {
  const clean = Array.from(
    value
      .normalize('NFC')
      .replace(/[<>:"/\\|?*\p{Cc}]/gu, '_')
      .trim(),
  )
    .slice(0, 60)
    .join('')
    .replace(/[. ]+$/, '');
  return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(clean) ? '_' + clean : clean || t('未命名');
}

function mediaFiles(db: DatabaseSync, library: string, options: Options) {
  const names = new Map<string, string>();
  const lookup = db.prepare('SELECT filename,relative_path,mime FROM assets WHERE id=?');
  const anki = options.format === 'anki';
  const root = join(library, 'assets');
  const index: Record<string, string> = {};
  function render(text: string, folder: string) {
    return text.replace(/!\[\[asset:([^\]|]+)(?:\|([^\]]*))?\]\]/g, (_match, id: string, alias?: string) => {
      const asset = lookup.get(id);
      if (!asset) throw Error(t('缺少附件：{0}', id));
      let name = names.get(id);
      if (!name) {
        const filename = basename(String(asset.filename));
        const suffix = extname(filename)
          .toLowerCase()
          .replace(/[^.a-z0-9]/g, '')
          .slice(0, 12);
        const number = String(names.size);
        name =
          names.size +
          1 +
          '-' +
          component(basename(filename, extname(filename))).replace(/[^\p{L}\p{N}_.-]/gu, '_') +
          suffix;
        names.set(id, name);
        if (!anki || options.media) {
          const source = realpathSync(join(root, String(asset.relative_path)));
          const rel = relative(realpathSync(root), source);
          if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) throw Error(t('无效请求。'));
          const destination = join(options.directory, anki ? number : join('_media', name));
          mkdirSync(dirname(destination), { recursive: true });
          copyFileSync(source, destination);
          index[number] = name;
        }
      }
      if (anki)
        return String(asset.mime).startsWith('audio/') || String(asset.mime).startsWith('video/')
          ? '[sound:' + name + ']'
          : '![](' + name + ')';
      return (
        '![[' +
        relative(folder, join(options.directory, '_media', name))
          .split(sep)
          .join('/') +
        (alias ? '|' + alias : '') +
        ']]'
      );
    });
  }
  return { render, index };
}

function markdown(db: DatabaseSync, root: string, render: (text: string, folder: string) => string) {
  const paths = new Map<string, string>();
  const folder = db.prepare('SELECT title,parent_id FROM system_folders WHERE id=? AND deleted_at IS NULL');
  const card = db.prepare(
    'SELECT n.title,s.folder_id,s.parent_card_id FROM system_cards s JOIN nodes n ON n.id=s.node_id WHERE s.node_id=? AND n.deleted_at IS NULL',
  );
  const used = new Set([join(root, '_media').toLowerCase()]);
  function location(id: string, isCard: boolean, ancestors = new Set<string>()): string {
    const key = (isCard ? 'card:' : 'folder:') + id;
    const found = paths.get(key);
    if (found) return found;
    if (ancestors.has(key)) throw Error(t('导入目录包含循环关系。'));
    ancestors.add(key);
    const row = (isCard ? card : folder).get(id);
    if (!row) return root;
    const parent = isCard ? row.parent_card_id : row.parent_id;
    const dir = parent
      ? location(String(parent), isCard, ancestors)
      : row.folder_id
        ? location(String(row.folder_id), false, ancestors)
        : root;
    const base = join(dir, component(String(row.title)));
    let path = base;
    let count = 1;
    while (used.has(path.toLowerCase()) || used.has((path + '.md').toLowerCase())) path = base + ' (' + ++count + ')';
    used.add(path.toLowerCase());
    if (isCard) used.add((path + '.md').toLowerCase());
    paths.set(key, path);
    return path;
  }
  for (const item of db
    .prepare('SELECT id FROM system_folders WHERE deleted_at IS NULL ORDER BY position,id')
    .iterate()) {
    mkdirSync(location(String(item.id), false), { recursive: true });
  }
  let cards = 0;
  for (const item of db
    .prepare(
      "SELECT n.id,n.content,n.content_objects FROM system_cards s JOIN nodes n ON n.id=s.node_id WHERE n.deleted_at IS NULL AND n.kind='material' ORDER BY s.position,n.id",
    )
    .iterate()) {
    const file = location(String(item.id), true) + '.md';
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      render(projectDocument(readStoredDocument(String(item.content), item.content_objects)), dirname(file)),
      { flag: 'wx' },
    );
    cards++;
  }
  return cards;
}

export function writeStudyFiles(library: string, options: Options) {
  const db = new DatabaseSync(join(library, 'library.sqlite'), { readOnly: true, timeout: 3000 });
  try {
    mkdirSync(options.directory);
    const anki = options.format === 'anki';
    if (anki && options.memory) {
      const history = join(library, 'history.sqlite');
      if (!existsSync(history)) throw Error(t('导出未完成。'));
      db.prepare('ATTACH DATABASE ? AS hist').run(history);
    }
    db.exec('PRAGMA query_only=ON; BEGIN');
    if (anki && options.memory)
      db.prepare('SELECT (SELECT count(*) FROM main.sqlite_schema),(SELECT count(*) FROM hist.sqlite_schema)').get();
    const media = mediaFiles(db, library, options);
    const cards = anki
      ? writeAnkiCollection(db, options.directory, options.memory, text => media.render(text, options.directory))
      : markdown(db, options.directory, media.render);
    if (anki) writeFileSync(join(options.directory, 'media'), JSON.stringify(media.index));
    return { cards, media: Object.keys(media.index).length };
  } finally {
    db.close();
  }
}
