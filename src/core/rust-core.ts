/** 跨端共享 Rust 核心（core-rs）加载器：PC 走 N-API 原生 `.node`，安卓 WebView 走 JNI `KasaneriCore`。 */
import { type AndroidCoreBridge, wrapAndroidBridge } from './rust-core-android';

export interface RustMemoryState {
  stability: number;
  difficulty: number;
}

export interface RustDecayFactor {
  decay: number;
  factor: number;
}

export interface RustHistoryEntry {
  rating: number;
  deltaT: number;
}

export interface RustFuzzBounds {
  lower: number;
  upper: number;
}

export interface RustCoreNative {
  coreVersion(): string;
  domainCallJson(op: string, argsJson: string): string;
  studyDayStartMs(nowMs: number, hour: number, tz?: string | null): number;
  studyOffsetDayStartMs(nowMs: number, hour: number, days: number, tz?: string | null): number;
  studyDayInterval(fromMs: number, toMs: number, hour: number, tz?: string | null): number;
  studyDayIndex(nowMs: number, hour: number, tz?: string | null): number;
  studyValidDate(value: string): boolean;
  studyHistoryCutoff(value: string, hour: number, tz?: string | null): number;
  fsrs6QuantizeStability(value: number): number;
  fsrs6QuantizeDifficulty(value: number): number;
  fsrs6DecayFactor(w20: number): RustDecayFactor;
  fsrs6ForgettingCurve(stability: number, elapsedDays: number, w20: number): number;
  fsrs6NextInterval(stability: number, desiredRetention: number, w20: number): number;
  fsrs6Step(
    weights: number[],
    memory: RustMemoryState | null | undefined,
    elapsedDays: number,
    rating: number,
    enableShortTerm?: boolean | null,
    retrievability?: number | null,
  ): RustMemoryState;
  fsrs6Forward(
    weights: number[],
    history: RustHistoryEntry[],
    initialState?: RustMemoryState | null,
    enableShortTerm?: boolean | null,
  ): RustMemoryState[];
  fuzzDelta(interval: number): number;
  fuzzBounds(interval: number): RustFuzzBounds;
  constrainedFuzzBounds(interval: number, minimum: number, maximum: number): RustFuzzBounds;
  minimumReviewFuzzInterval(interval: number, previous: number, maximum: number): number;
  stableRandom(seed: string): number;
  computeCmrrJson(weights?: number[] | null, maximumInterval?: number | null, horizonDays?: number | null): string;
  fsrs6ConvertCsvJson(inputJson: string): string;
  fsrs6BeginTask?(id: string): boolean;
  fsrs6CancelTask?(id: string): boolean;
  fsrs6EndTask?(id: string): boolean;
  fsrs6ComputeParametersJson(inputJson: string): string;
  fsrs6EvaluateJson(inputJson: string): string;
  fsrs6EvaluateSplitsJson(inputJson: string): string;
  fsrs6CompareJson(inputJson: string): string;
  fsrs6OptimizeCsvJson(inputJson: string): string;
  fsrs6RetentionReportJson(inputJson: string): string;
  storageOpenJson(dataDir: string, initIfEmpty?: boolean | null): string;
  storageClose(handle: number): boolean;
  storageMobileCallJson(handle: number, op: string, argsJson: string): string;
  storageInconsistentHistory(dataDir: string): boolean;
  storageInfoJson(handle: number): string;
  storageAssertInvariantsJson(handle: number): string;
  storageAuditPlansJson(handle: number): string;
  storageFtsSync(handle: number, nodeId: string, deferBody?: boolean | null): void;
  storageFtsDelete(handle: number, nodeId: string): void;
  storageFtsFlush(handle: number, limit?: number | null): number;
  storageTreeOutlineJson(handle: number, zone: string, nowMs: number): string;
  storageTreeChildrenJson(handle: number, reqJson: string): string;
  storageCardGetJson(handle: number, id: string): string;
  storageCardSaveJson(handle: number, reqJson: string): string;
  storageCardCreateJson(handle: number, reqJson: string): string;
  storageBrowseJson(handle: number, reqJson: string): string;
  storageReviewQueueJson(
    handle: number,
    deckId: string | null | undefined,
    nowMs: number,
    limit?: number | null,
  ): string;
  storageTodoQueueJson(
    handle: number,
    folderId: string | null | undefined,
    nowMs: number,
    limit?: number | null,
  ): string;
  storageCommitReviewJson(handle: number, reqJson: string): void;
  storageUndoReviewJson(handle: number, reqJson: string): boolean;
  storageCommitTodoJson(handle: number, reqJson: string): void;
  storageUndoTodoJson(handle: number, reqJson: string): boolean;
  storageTrainingCursorJson(
    handle: number,
    deckId: string | null | undefined,
    sinceMs: number,
    afterRowid: number,
    limit?: number | null,
  ): string;
  storageRescheduleBatchJson(handle: number, updatesJson: string): number;
  storageGraphJson(
    handle: number,
    focusId?: string | null,
    hops?: number | null,
    maxNodes?: number | null,
    maxEdges?: number | null,
  ): string;
  storageMigrateLegacySnapshotJson(handle: number, snapshotJson: string): string;
  storageBackupMain(handle: number, destPath: string): void;
  sqlOpen(path: string, readOnly?: boolean | null): number;
  sqlClose(handle: number): boolean;
  sqlExec(handle: number, sql: string): void;
  sqlRunJson(handle: number, sql: string, paramsJson: string): string;
  sqlQueryJson(handle: number, sql: string, paramsJson: string, singleRow: boolean): string;
  sqlInTransaction(handle: number): boolean;
  syncDeviceProof(passphrase: string, challenge: string, deviceId: string): string;
  syncTokenV1(passphrase: string, method: string, path: string, body: string): string;
  syncRequestTokenV2(
    passphrase: string,
    method: string,
    path: string,
    body: string,
    timestamp: string,
    nonce: string,
  ): string;
  syncSignedHeadersJson(
    passphrase: string,
    method: string,
    path: string,
    body: string,
    nowMs: number,
    nonce?: string | null,
  ): string;
  syncVerifyRequestJson(inputJson: string): number;
  syncCheckPeerJson(peerJson: string, expectedVersion: string, localDeviceId: string, nowMs: number): boolean;
  syncEventIdsDigest(idsJson: string): string;
  syncEventBucketsJson(idsJson: string): string;
  syncDiffBucketsJson(localJson: string, remoteJson: string): string;
  syncEventDiffJson(localIdsJson: string, remoteIdsJson: string): string;
  syncMergeContentJson(reqJson: string): string;
  syncPristineForForce?(root: string): boolean;
  syncForceIndexJson?(root: string): string;
  syncGroupForceCandidatesJson(entriesJson: string): string;
  syncValidateForceConfirmationJson(confirmationJson: string, acceptedJson: string): string;
  syncGapCountsJson(devicesJson: string): string;
  syncGapDiffJson(localIndexId: string, remoteIndexId: string, localIdsJson: string, remoteIdsJson: string): string;
  syncMergeGapReceiptJson(existingJson: string | null, incomingJson: string): string;
  syncSummarizeGapJson(sharedId: string, localIndexId: string, localIdsJson: string, receiptsJson: string): string;
  syncMergeSettingJson(localJson: string | null | undefined, remoteJson: string): string;
  syncRaceAddressesJson(
    addressesJson: string,
    staggerMs?: number | null,
    probeMs?: number | null,
    budgetMs?: number | null,
  ): string;
  syncEncodeLanBeacon(beaconJson: string): string;
  syncDecodeLanBeacon(payload: string): string;
  syncAutoDelayMs(consecutiveFailures: number, hasLocalDirty: boolean): number;
  packagePackBackupJson(sourceDir: string, destKnPath: string, libraryName: string): string;
  packageInspectJson(knPath: string): string;
  packageImportV48Json(knPath: string, targetDir: string): string;
  packageRetentionPlanJson(namesJson: string, currentName: string, retentionDays: number, keepLast: number): string;
}

interface NodeFsLike {
  existsSync(path: string): boolean;
}

interface NodePathLike {
  dirname(path: string): string;
  join(...parts: string[]): string;
  resolve(...parts: string[]): string;
}

interface GlobalWithCoreBridge {
  KasaneriCore?: AndroidCoreBridge;
}

let cachedCore: RustCoreNative | null | undefined;

function tryLoadNodeCore(): RustCoreNative | null {
  if (typeof process === 'undefined' || typeof process.versions?.node !== 'string') return null;
  if (typeof require !== 'function') return null;
  try {
    const fsId = ['node', 'fs'].join(':');
    const pathId = ['node', 'path'].join(':');
    const fs = require(fsId) as NodeFsLike;
    const path = require(pathId) as NodePathLike;
    const fileName = `kasaneri-core.${process.platform}-${process.arch}.node`;
    const candidates: string[] = [];
    const envPath = process.env.KASANERI_CORE_PATH;
    if (envPath) candidates.push(path.resolve(envPath));
    const startDirs: string[] = [];
    if (typeof __dirname === 'string' && __dirname) startDirs.push(__dirname);
    const resourcesPath = 'resourcesPath' in process ? process.resourcesPath : undefined;
    if (typeof resourcesPath === 'string' && resourcesPath) {
      startDirs.push(path.join(resourcesPath, 'app'));
      startDirs.push(resourcesPath);
    }
    startDirs.push(process.cwd());
    for (const start of startDirs) {
      let current = path.resolve(start);
      for (let depth = 0; depth < 6; depth++) {
        candidates.push(path.join(current, 'native', fileName));
        const parent = path.dirname(current);
        if (parent === current) break;
        current = parent;
      }
    }
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return require(candidate) as RustCoreNative;
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function getRustCore(): RustCoreNative | null {
  if (cachedCore !== undefined) return cachedCore;
  const nodeCore = tryLoadNodeCore();
  if (nodeCore) {
    cachedCore = nodeCore;
    return cachedCore;
  }
  const androidBridge =
    typeof globalThis !== 'undefined' ? (globalThis as GlobalWithCoreBridge).KasaneriCore : undefined;
  if (androidBridge && typeof androidBridge.coreVersion === 'function') {
    cachedCore = wrapAndroidBridge(androidBridge);
    return cachedCore;
  }
  cachedCore = null;
  return null;
}

export function isRustCoreLoaded(): boolean {
  return getRustCore() !== null;
}

export function requireRustCore(): RustCoreNative {
  const core = getRustCore();
  if (!core) {
    throw new Error('共享 Rust 核心（core-rs）未加载，请检查原生模块或 JNI 桥接。');
  }
  return core;
}

export function callRustDomain<T>(op: string, args: object = {}): T {
  return JSON.parse(requireRustCore().domainCallJson(op, JSON.stringify(args))) as T;
}

export function rustCoreVersion(): string | null {
  return getRustCore()?.coreVersion() ?? null;
}
