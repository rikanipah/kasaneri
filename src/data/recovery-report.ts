/** 只读导出，卡片与历史分开列示，不从错配的记录推断当前排程。 */
import { existsSync, createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, open, realpath, rm } from 'node:fs/promises';
import { isAbsolute, join, relative, sep, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { t } from '../core/i18n';

function escape(value: unknown) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}
async function asset(dir: string, out: string, id: string, name: string) {
  if (!/^[a-f0-9]{64}$/.test(id)) return;
  let file = join(dir, 'assets');
  if (!(await lstat(file)).isDirectory()) return;
  const parts = name.split(/[\\/]/);
  for (const [i, part] of parts.entries()) {
    if (!part || /[. ]$|[:<>?"*|]/.test(part)) return;
    file = join(file, part);
    const stat = await lstat(file);
    if (i === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()) return;
  }
  const ext = name.match(/\.(png|jpe?g|gif|webp|mp3|mp4|pdf|wav|txt)$/i)?.[0] ?? '.bin';
  const staged = join(out, id + '.partial');
  await copyFile(file, staged);
  try {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(staged)) hash.update(chunk);
    if (hash.digest('hex') !== id) return;
    await copyFile(staged, join(out, id + ext));
    return id + ext;
  } finally {
    await rm(staged, { force: true });
  }
}
export async function writeRecoveryReport(dir: string, folder: string) {
  const root = await realpath(dir);
  const parent = await realpath(folder);
  const rel = relative(dirname(root), parent);
  if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) throw Error(t('资料库目录重复或相互嵌套。'));
  const out = await mkdtemp(join(parent, 'KN-recovery-'));
  try {
    await mkdir(join(out, 'assets'));
    const report = await open(join(out, 'index.html'), 'wx');
    try {
      await report.writeFile(`<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline'">
 <title>${t('只读恢复')}</title><style>body{max-width:960px;margin:40px auto;font:16px/1.6 system-ui}article{white-space:pre-wrap;overflow-wrap:anywhere;padding:14px;border-bottom:1px solid #ccc}</style>
 <h1>${t('只读恢复')}</h1><p>${t('资料库完整性校验失败，主库与算法历史库的版本不匹配，已阻止写入。')}</p>`);
      for (const [file, tables] of [
        ['library.sqlite', ['nodes', 'assets']],
        ['history.sqlite', ['review_log', 'reading_log', 'study_operations', 'anki_review_log']],
      ] as const) {
        const path = join(root, file);
        if (!existsSync(path) || !(await lstat(path)).isFile()) continue;
        const db = new DatabaseSync(path, { readOnly: true });
        try {
          db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN');
          for (const table of tables) {
            if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)) continue;
            await report.writeFile('<h2>' + table + '</h2>');
            for (const row of db.prepare('SELECT * FROM ' + table).iterate()) {
              let item = escape(JSON.stringify(row));
              if (table === 'nodes')
                item =
                  '<strong>' +
                  escape(row.title) +
                  '</strong>\n' +
                  escape(row.content) +
                  '\n' +
                  escape(row.answer) +
                  '\n' +
                  escape(row.id) +
                  '\n' +
                  escape(row.content_objects) +
                  '\n' +
                  escape(row.answer_objects);
              if (table === 'assets') {
                const link = await asset(root, join(out, 'assets'), String(row.id), String(row.relative_path)).catch(
                  error => {
                    if (error.code !== 'ENOENT') throw error;
                  },
                );
                item = link
                  ? '<a href="assets/' + link + '">' + escape(row.filename) + '</a> ' + escape(row.id)
                  : escape(row.filename) + ' · ' + t('附件 SHA-256 校验失败。');
              }
              await report.writeFile('<article>' + item + '</article>');
            }
          }
        } finally {
          db.close();
        }
      }
    } finally {
      await report.close();
    }
    return join(out, 'index.html');
  } catch (error) {
    await rm(out, { recursive: true, force: true });
    throw error;
  }
}
