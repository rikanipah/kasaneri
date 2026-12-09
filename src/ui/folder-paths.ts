/** 根据文件夹父子关系生成牌组显示路径。 */
export interface FolderNode {
  id: string;
  title: string;
  parentId: string | null;
}

export function folderPaths(folders: FolderNode[]): Array<{ id: string; path: string }> {
  const byId = new Map(folders.map(folder => [folder.id, folder]));
  const pathOf = (start: FolderNode | undefined | null): string => {
    const parts: string[] = [],
      seen = new Set<string>();
    let cursor: FolderNode | null | undefined = start;
    while (cursor && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      parts.unshift(cursor.title);
      cursor = cursor.parentId ? byId.get(cursor.parentId) : null;
    }
    return parts.join('/');
  };
  return folders
    .map(folder => ({ id: folder.id, path: pathOf(folder) }))
    .sort((left, right) => left.path.localeCompare(right.path));
}
