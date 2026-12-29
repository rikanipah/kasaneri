/** 生成与校验工作库附件相对路径：新附件按 哈希前两位/完整 SHA-256/原始文件名 分目录存放，兼容旧版扁平路径。 */

const HASH_PATTERN = /^[a-f0-9]{64}$/;
const LEGACY_SUFFIX_PATTERN = /^\.[a-z0-9.]{1,11}$/i;
const FORBIDDEN_CHARS = /[<>:"/\\|?*\x00-\x1f\x7f\p{Cs}]/gu;
const RESERVED_DEVICE = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(\.|$)/i;
const MAX_FILENAME_UNITS = 80;
const MAX_FILENAME_BYTES = 160;
const MAX_EXTENSION_UNITS = 16;

function isSafeSegment(name: string): boolean {
  if (!name || name === '.' || name === '..') return false;
  if (/[<>:"/\\|?*\x00-\x1f\x7f\p{Cs}]|[. ]$/u.test(name)) return false;
  if (RESERVED_DEVICE.test(name)) return false;
  return true;
}

function isLegacyHashName(id: string, name: string): boolean {
  if (name === id) return true;
  if (!name.startsWith(id)) return false;
  const suffix = name.slice(id.length);
  return LEGACY_SUFFIX_PATTERN.test(suffix) && !suffix.endsWith('.');
}

function trimByLimit(text: string, maxUnits: number, maxBytes: number): string {
  let out = '';
  let units = 0;
  let bytes = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (units + ch.length > maxUnits || bytes + chBytes > maxBytes) break;
    out += ch;
    units += ch.length;
    bytes += chBytes;
  }
  return out;
}

/** 将原始文件名清洗为跨平台安全、防长路径截断且保留扩展名的单段文件名。 */
export function safeAssetFilename(rawFilename: string): string {
  const leaf = rawFilename.split(/[\\/]/).pop() ?? '';
  const cleaned = leaf
    .normalize('NFC')
    .replace(FORBIDDEN_CHARS, '_')
    .trim()
    .replace(/[. ]+$/u, '');
  const dot = cleaned.lastIndexOf('.');
  let rawStem = dot > 0 ? cleaned.slice(0, dot) : dot === 0 ? '' : cleaned;
  let ext = dot >= 0 ? cleaned.slice(dot) : '';
  if (ext.length > MAX_EXTENSION_UNITS || !/^\.[a-z0-9._-]+$/i.test(ext) || ext.endsWith('.')) {
    rawStem = cleaned;
    ext = '';
  }
  const extBytes = Buffer.byteLength(ext, 'utf8');
  const maxStemUnits = Math.max(1, MAX_FILENAME_UNITS - ext.length);
  const maxStemBytes = Math.max(1, MAX_FILENAME_BYTES - extBytes);
  let stem = trimByLimit(rawStem.trim(), maxStemUnits, maxStemBytes).replace(/[. ]+$/u, '');
  if (!stem || stem === '.' || stem === '..') stem = 'file';
  if (RESERVED_DEVICE.test(stem + ext)) {
    stem = '_' + trimByLimit(stem, Math.max(1, maxStemUnits - 1), Math.max(1, maxStemBytes - 1)).replace(/[. ]+$/u, '');
  }
  const result = stem + ext;
  return isSafeSegment(result) ? result : 'file';
}

export function buildAssetRelativePath(id: string, filename: string): string {
  if (!HASH_PATTERN.test(id)) throw Error('Invalid asset SHA-256');
  return `${id.slice(0, 2)}/${id}/${safeAssetFilename(filename)}`;
}

/** 校验工作库附件相对路径：接受新版三级分目录与旧版一级/二级哈希路径。 */
export function isValidAssetRelativePath(id: string, relativePath: string): boolean {
  if (!HASH_PATTERN.test(id) || typeof relativePath !== 'string' || !relativePath) return false;
  const parts = relativePath.split(/[\\/]/);
  if (parts.length === 1) return isLegacyHashName(id, parts[0]);
  if (parts.length === 2) return parts[0] === id.slice(0, 2) && isLegacyHashName(id, parts[1]);
  if (parts.length === 3) return parts[0] === id.slice(0, 2) && parts[1] === id && isSafeSegment(parts[2]);
  return false;
}
