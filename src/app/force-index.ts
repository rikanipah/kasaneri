/** 随暂存库一次换入，只记录本机安装时的证据，不接受对端传入的索引。 */
import { writeFile } from 'node:fs/promises';
import { lstatSync, readFileSync } from 'node:fs';
import { t } from '../core/i18n';
import { join } from 'node:path';
import type { RestoreOffer } from '../core/model';
import { rustSync } from '../sync/rust-sync-client';

const file = 'recovery-index.json';
const identity = (offer: RestoreOffer) => JSON.stringify([1, offer.sharedId, offer.generation, offer.digest]);

export async function saveForceIndex(dir: string, offer: RestoreOffer) {
  const index = { id: identity(offer), entries: rustSync.forceIndex(dir) };
  await writeFile(join(dir, file), JSON.stringify(index), { flag: 'wx' });
}

/** 未知和空差异必须区分。只比较同一设备安装时与当前的业务数据。 */
export function forceIndexChanges(dir: string, offer: RestoreOffer): string[] | undefined {
  const path = join(dir, file);
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.size > 16384) return;
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    if (saved?.id !== identity(offer) || !Array.isArray(saved.entries)) return;
    const current = rustSync.forceIndex(dir);
    if (saved.entries.length !== current.length || !saved.entries.every((v: unknown) => typeof v === 'string')) return;
    const diff = rustSync.gapDiff<{ comparable: boolean; missingLocally: string[]; missingRemotely: string[] }>(
      saved.id, identity(offer), saved.entries, current,
    );
    if (!diff.comparable) return;
    return [...new Set([...diff.missingLocally, ...diff.missingRemotely].map(item => item.split(':')[0]))];
  } catch {
    return undefined;
  }
}

export function requireUnchangedBaseline(dir: string, offer: RestoreOffer | undefined, generation: string | null) {
  if (generation === null && !offer && rustSync.pristineForForce(dir)) return;
  const changes = offer?.force && offer.generation === generation ? forceIndexChanges(dir, offer) : undefined;
  if (!changes || changes.length) throw Error(t('无法确认本机与原基准一致，请在强制同步中核对后再覆盖。'));
}
