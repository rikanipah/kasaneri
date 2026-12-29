/** 跨端共享 Rust 同步协议、三路冲突合并、网络竞速与 `.kn` 备份包客户端（kn-sync）。 */
import { getRustCore, type RustCoreNative } from '../core/rust-core';

export interface RustSignedSyncHeaders {
  protocol: string;
  time: string;
  nonce: string;
  token: string;
}

export interface RustEventIndexBucket {
  bucket: string;
  count: number;
  digest: string;
}

export interface RustEventIndexDiff {
  identical: boolean;
  localDigest: string;
  remoteDigest: string;
  missingLocally: string[];
  missingRemotely: string[];
}

export interface RustContentVersionSnapshot {
  versionId: string;
  parents: string[];
  title: string;
  content: string;
  answer: string;
  tags: string[];
  deleted: boolean;
}

export interface RustThreeWayMergeOutcome {
  status: string;
  merged: RustContentVersionSnapshot | null;
  conflictFields: string[];
  lcaVersionId: string | null;
}

export interface RustKnBackupResult {
  outputPath: string;
  format: string;
  cardCount: number;
  assetCount: number;
  bytes: number;
  manifestSha256: string;
}

export interface RustKnPackageInspection {
  valid: boolean;
  format: string;
  libraryName: string;
  schemaVersion: number;
  cardCount: number;
  assetCount: number;
  missingAssets: string[];
  mainSha256: string;
  historySha256: string;
}

export interface RustKnImportResult {
  targetDir: string;
  schemaVersion: number;
  cardCount: number;
  assetsInstalled: number;
  invariantsOk: boolean;
}

export interface RustAddressRaceResult {
  winner: string | null;
  elapsedMs: number;
  attempted: number;
}

function requireCore(): RustCoreNative {
  const core = getRustCore();
  if (!core) throw new Error('Rust 核心（core-rs）未加载，无法调用同步与备份引擎');
  return core;
}

export const rustSync = {
  deviceProof(passphrase: string, challenge: string, deviceId: string): string {
    return requireCore().syncDeviceProof(passphrase, challenge, deviceId);
  },
  signedHeaders(
    passphrase: string,
    method: string,
    path: string,
    body: string,
    nowMs = Date.now(),
    nonce?: string,
  ): RustSignedSyncHeaders {
    return JSON.parse(
      requireCore().syncSignedHeadersJson(passphrase, method, path, body, nowMs, nonce ?? null),
    ) as RustSignedSyncHeaders;
  },
  verifyRequest(input: {
    protocol?: string | null;
    time?: string | null;
    nonce?: string | null;
    token?: string | null;
    passphrase: string;
    method: string;
    path: string;
    body: string;
    nowMs: number;
  }): number {
    return requireCore().syncVerifyRequestJson(JSON.stringify(input));
  },
  checkPeer(
    peer: {
      app?: string;
      version?: string;
      deviceId?: string;
      priorityScale?: string;
      contentVersions?: number;
      studyChanges?: number;
      eventReceipts?: number;
      discardReceipts?: number;
      nowMs?: number;
    },
    expectedVersion: string,
    localDeviceId: string,
    nowMs = Date.now(),
  ): boolean {
    return requireCore().syncCheckPeerJson(JSON.stringify(peer), expectedVersion, localDeviceId, nowMs);
  },
  eventIdsDigest(ids: readonly string[]): string {
    return requireCore().syncEventIdsDigest(JSON.stringify(ids));
  },
  eventBuckets(ids: readonly string[]): RustEventIndexBucket[] {
    return JSON.parse(requireCore().syncEventBucketsJson(JSON.stringify(ids))) as RustEventIndexBucket[];
  },
  diffBuckets(local: readonly RustEventIndexBucket[], remote: readonly RustEventIndexBucket[]): string[] {
    return JSON.parse(requireCore().syncDiffBucketsJson(JSON.stringify(local), JSON.stringify(remote))) as string[];
  },
  eventDiff(localIds: readonly string[], remoteIds: readonly string[]): RustEventIndexDiff {
    return JSON.parse(
      requireCore().syncEventDiffJson(JSON.stringify(localIds), JSON.stringify(remoteIds)),
    ) as RustEventIndexDiff;
  },
  mergeContent(req: {
    base: RustContentVersionSnapshot | null;
    local: RustContentVersionSnapshot;
    remote: RustContentVersionSnapshot;
    history?: RustContentVersionSnapshot[];
  }): RustThreeWayMergeOutcome {
    return JSON.parse(requireCore().syncMergeContentJson(JSON.stringify(req))) as RustThreeWayMergeOutcome;
  },
  pristineForForce(root: string): boolean {
    return requireCore().syncPristineForForce?.(root) === true;
  },
  forceIndex(root: string): string[] {
    const read = requireCore().syncForceIndexJson;
    if (!read) throw Error('syncForceIndexJson unavailable');
    return JSON.parse(read(root));
  },
  groupForceCandidates<T>(entries: readonly unknown[]): T {
    return JSON.parse(requireCore().syncGroupForceCandidatesJson(JSON.stringify(entries))) as T;
  },
  validateForceConfirmation<T>(confirmation: unknown, accepted: readonly unknown[]): T {
    return JSON.parse(
      requireCore().syncValidateForceConfirmationJson(JSON.stringify(confirmation), JSON.stringify(accepted)),
    ) as T;
  },
  summarizeGap<T>(sharedId: string, localIndexId: string, localIds: readonly string[], receipts: readonly unknown[]): T {
    return JSON.parse(
      requireCore().syncSummarizeGapJson(sharedId, localIndexId, JSON.stringify(localIds), JSON.stringify(receipts)),
    ) as T;
  },
  mergeGapReceipt<T>(existing: unknown | null, incoming: unknown): T {
    return JSON.parse(
      requireCore().syncMergeGapReceiptJson(existing == null ? null : JSON.stringify(existing), JSON.stringify(incoming)),
    ) as T;
  },
  gapCounts<T>(devices: readonly unknown[]): T {
    return JSON.parse(requireCore().syncGapCountsJson(JSON.stringify(devices))) as T;
  },
  gapDiff<T>(localIndexId: string, remoteIndexId: string, localIds: readonly string[], remoteIds: readonly string[]): T {
    return JSON.parse(
      requireCore().syncGapDiffJson(localIndexId, remoteIndexId, JSON.stringify(localIds), JSON.stringify(remoteIds)),
    ) as T;
  },
  raceAddresses(
    addresses: readonly string[],
    opts?: { staggerMs?: number; probeMs?: number; budgetMs?: number },
  ): RustAddressRaceResult {
    return JSON.parse(
      requireCore().syncRaceAddressesJson(
        JSON.stringify(addresses),
        opts?.staggerMs ?? null,
        opts?.probeMs ?? null,
        opts?.budgetMs ?? null,
      ),
    ) as RustAddressRaceResult;
  },
  packKnBackup(sourceDir: string, destKnPath: string, libraryName: string): RustKnBackupResult {
    return JSON.parse(requireCore().packagePackBackupJson(sourceDir, destKnPath, libraryName)) as RustKnBackupResult;
  },
  inspectKnPackage(knPath: string): RustKnPackageInspection {
    return JSON.parse(requireCore().packageInspectJson(knPath)) as RustKnPackageInspection;
  },
  importKnToV48(knPath: string, targetDir: string): RustKnImportResult {
    return JSON.parse(requireCore().packageImportV48Json(knPath, targetDir)) as RustKnImportResult;
  },
};
