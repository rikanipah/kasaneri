// 核对正文、快照和待处理同步版本中的附件引用。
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

const legacyAssetRef = /\[\[asset:([^|\]]+)/g;

export function extractNodeAssetIds(
  content: string,
  answer: string,
  contentObjects: string,
  answerObjects: string,
): string[] {
  const ids = new Set<string>();
  for (const encoded of [contentObjects, answerObjects]) {
    if (!encoded || encoded === '[]') continue;
    try {
      const parsed = JSON.parse(encoded) as Array<{ embed?: { assetId?: string } }>;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const id = item?.embed?.assetId;
          if (typeof id === 'string' && id) ids.add(id);
        }
      }
    } catch {
      // 历史损坏对象数组跳过，不阻塞其余附件引用提取
    }
  }
  for (const text of [content, answer]) {
    if (!text || !text.includes('[[asset:')) continue;
    legacyAssetRef.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = legacyAssetRef.exec(text)) !== null) {
      if (match[1]) ids.add(match[1]);
    }
  }
  return [...ids];
}

// 只从待处理卡片按节点索引查找。选择冲突版本并应用后，对应卡片退出待处理队列。
export function pendingAssetIds(sql: Pick<SqlCore, 'query'>): Set<string> {
  const ids = new Set<string>();
  if (!sql.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='sync_content_pending'").get()) return ids;
  for (const row of sql
    .query(`SELECT v.value->>'$.content' AS content,v.value->>'$.answer' AS answer
      FROM sync_content_pending p CROSS JOIN sync_content_versions v ON v.node_id=p.node_id
      WHERE instr(v.value,'[[asset:')>0`)
    .iterate()) {
    for (const id of extractNodeAssetIds(String(row.content ?? ''), String(row.answer ?? ''), '[]', '[]')) ids.add(id);
  }
  return ids;
}
