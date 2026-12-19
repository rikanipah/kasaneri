// 扫描可能没有登记关联行的旧正文、恢复快照和同步候选。
import type { SqlCore } from '../connection';
export function excludeCacheReferences(sql: Pick<SqlCore, 'query'>, free: Set<string>): boolean {
  // 包括软删除卡和旧导入缺失的关联行。无法解码时不返回许可。
  for (const row of sql
    .query(`SELECT content,answer,content_objects,answer_objects FROM nodes
        UNION ALL SELECT content,answer,content_objects,answer_objects FROM local_file_snapshots
        UNION ALL SELECT '', '',value,'[]' FROM sync_content_versions`)
    .iterate()) {
    const fields = [
      row.content,
      row.answer,
      JSON.stringify(JSON.parse(String(row.content_objects))),
      JSON.stringify(JSON.parse(String(row.answer_objects))),
    ];
    for (const field of fields) {
      if (typeof field !== 'string') return false;
      for (const match of field.matchAll(/[a-f0-9]{64,}/gi)) {
        if (match[0].length === 64) free.delete(match[0].toLowerCase());
        else for (const id of free) if (match[0].toLowerCase().includes(id)) free.delete(id);
      }
    }
    if (!free.size) return false;
  }
  return true;
}
