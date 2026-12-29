/** 校验同步与本机构建清单共用的构建身份。 */
export interface BuildIdentity {
  commit: string;
  digest: string;
  schema: number;
}

export type LooseBuildIdentity = { commit?: string | null; digest?: string | null; schema?: number | null };

export function hasPeerBuildMismatch(
  localVersion: string,
  localBuild: LooseBuildIdentity | null | undefined,
  peerVersions: Record<string, string> | undefined,
  peerBuilds: Record<string, LooseBuildIdentity | undefined> | undefined,
): boolean {
  const addresses = new Set([...Object.keys(peerVersions || {}), ...Object.keys(peerBuilds || {})]);
  for (const addr of addresses) {
    const peerVersion = peerVersions?.[addr];
    if (localVersion && peerVersion && peerVersion !== localVersion) {
      return true;
    }
    const peerBuild = peerBuilds?.[addr];
    if (localBuild?.digest && peerBuild?.digest) {
      if (localBuild.digest !== peerBuild.digest) return true;
      const localSchema = localBuild.schema;
      const peerSchema = peerBuild.schema;
      if (
        typeof localSchema === 'number' &&
        Number.isFinite(localSchema) &&
        typeof peerSchema === 'number' &&
        Number.isFinite(peerSchema) &&
        localSchema !== peerSchema
      ) {
        return true;
      }
    }
  }
  return false;
}

type RawBuildIdentity = {
  dirty?: unknown;
  commit?: unknown;
  digest?: unknown;
  schema?: unknown;
};

export function parseBuildIdentity(input: unknown): BuildIdentity | null {
  if (!input || typeof input !== 'object') return null;
  const value = input as RawBuildIdentity;
  if (
    value.dirty === true ||
    typeof value.commit !== 'string' ||
    !/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(value.commit) ||
    typeof value.digest !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.digest) ||
    !Number.isSafeInteger(value.schema) ||
    Number(value.schema) < 1
  )
    return null;
  return { commit: value.commit, digest: value.digest, schema: Number(value.schema) };
}
