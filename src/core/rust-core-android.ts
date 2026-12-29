/** 安卓 WebView JNI 桥（window.KasaneriCore）到统一 RustCoreNative 接口的薄适配器。 */
import type { RustCoreNative, RustFuzzBounds, RustMemoryState } from './rust-core';

export interface AndroidCoreBridge {
  coreVersion(): string;
  domainCallJson?(inputJson: string): string;
  fsrs6StepJson(inputJson: string): string;
  fsrs6ForwardJson(inputJson: string): string;
  fsrs6ForgettingCurveJson(inputJson: string): string;
  fsrs6NextIntervalJson(inputJson: string): string;
  computeCmrrJson(inputJson: string): string;
  optimizeFsrs6CsvJson(inputJson: string): string;
  retentionReportJson(inputJson: string): string;
  storageCallJson?(inputJson: string): string;
  syncCallJson?(inputJson: string): string;
}

interface JniEnvelope<T> {
  ok: boolean;
  data?: T;
  error?: { code?: string; message?: string };
}

function unwrapJni<T>(raw: string): T {
  const parsed = JSON.parse(raw) as JniEnvelope<T>;
  if (!parsed.ok) {
    throw new Error(parsed.error?.message || 'Rust 核心调用失败');
  }
  return parsed.data as T;
}

export function wrapAndroidBridge(bridge: AndroidCoreBridge): RustCoreNative {
  const q = Math.fround;
  const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);
  const quantize = (v: number, scale: number, lo: number, hi: number) =>
    !Number.isFinite(v) || v <= 0 ? v : clamp(q(Math.round(q(q(v) * scale)) / scale), lo, hi);
  const fuzzDeltaLocal = (interval: number) =>
    !(interval >= 2.5)
      ? 0
      : 1 +
        0.15 * Math.max(0, Math.min(interval, 7) - 2.5) +
        0.1 * Math.max(0, Math.min(interval, 20) - 7) +
        0.05 * Math.max(0, interval - 20);
  const fuzzBoundsLocal = (interval: number): RustFuzzBounds => {
    const d = fuzzDeltaLocal(interval);
    return { lower: Math.round(interval - d), upper: Math.round(interval + d) };
  };
  const constrainedLocal = (interval: number, minimum: number, maximum: number): RustFuzzBounds => {
    const min = Math.min(minimum, maximum);
    const clamped = Math.min(Math.max(interval, min), maximum);
    let { lower, upper } = fuzzBoundsLocal(clamped);
    lower = Math.min(Math.max(lower, min), maximum);
    upper = Math.min(Math.max(upper, min), maximum);
    if (upper === lower && upper > 2 && upper < maximum) upper = lower + 1;
    return { lower, upper };
  };
  const callDomain = <T>(op: string, args?: object): T => {
    if (typeof bridge.domainCallJson !== 'function') {
      throw new Error('安卓 JNI 未提供 domainCallJson 入口');
    }
    return unwrapJni<T>(bridge.domainCallJson(JSON.stringify({ op, args: args ?? {} })));
  };
  const callStorage = <T>(op: string, handle: number | undefined, args?: object): T => {
    if (typeof bridge.storageCallJson !== 'function') {
      throw new Error('安卓 JNI 未提供 storageCallJson 入口');
    }
    return unwrapJni<T>(bridge.storageCallJson(JSON.stringify({ op, handle, args: args ?? {} })));
  };
  const callSync = <T>(op: string, args?: object): T => {
    if (typeof bridge.syncCallJson !== 'function') {
      throw new Error('安卓 JNI 未提供 syncCallJson 入口');
    }
    return unwrapJni<T>(bridge.syncCallJson(JSON.stringify({ op, args: args ?? {} })));
  };
  const LN_0_9 = q(Math.log(q(0.9)));
  let cachedW20 = NaN;
  let cachedDecay = 0;
  let cachedFactor = 0;
  const decayFactorLocal = (w20: number) => {
    const w = q(w20);
    if (w !== cachedW20) {
      cachedW20 = w;
      cachedDecay = q(-w);
      cachedFactor = q(q(Math.exp(q(LN_0_9 / cachedDecay))) - 1);
    }
    return { decay: cachedDecay, factor: cachedFactor };
  };
  return {
    coreVersion: () => unwrapJni<string>(bridge.coreVersion()),
    domainCallJson: (op, argsJson) => JSON.stringify(callDomain(op, argsJson ? JSON.parse(argsJson) : {})),
    studyDayStartMs: (nowMs, hour, tz) =>
      Number.isFinite(nowMs) && Math.abs(nowMs) <= 8.64e15
        ? callDomain<number>('dayStartMs', { nowMs: Math.trunc(nowMs), hour, tz: tz ?? null })
        : NaN,
    studyOffsetDayStartMs: (nowMs, hour, days, tz) => {
      if (!Number.isFinite(nowMs) || Math.abs(nowMs) > 8.64e15 || !Number.isFinite(days)) return NaN;
      try {
        const ms = callDomain<number>('offsetStudyDayStart', {
          nowMs: Math.trunc(nowMs),
          hour,
          days: Math.trunc(days),
          tz: tz ?? null,
        });
        return Math.abs(ms) <= 8.64e15 ? ms : NaN;
      } catch {
        return NaN;
      }
    },
    studyDayInterval: (fromMs, toMs, hour, tz) =>
      Number.isFinite(fromMs) && Math.abs(fromMs) <= 8.64e15 && Number.isFinite(toMs) && Math.abs(toMs) <= 8.64e15
        ? callDomain<number>('studyDayInterval', {
            fromMs: Math.trunc(fromMs),
            toMs: Math.trunc(toMs),
            hour,
            tz: tz ?? null,
          })
        : NaN,
    studyDayIndex: (nowMs, hour, tz) =>
      Number.isFinite(nowMs) && Math.abs(nowMs) <= 8.64e15
        ? callDomain<number>('studyDayIndex', { nowMs: Math.trunc(nowMs), hour, tz: tz ?? null })
        : NaN,
    studyValidDate: value => callDomain<boolean>('validStudyDate', { value }),
    studyHistoryCutoff: (value, hour, tz) => callDomain<number>('studyHistoryCutoff', { value, hour, tz: tz ?? null }),
    fsrs6QuantizeStability: value => quantize(value, 10000, q(0.001), 36500),
    fsrs6QuantizeDifficulty: value => quantize(value, 1000, 1, 10),
    fsrs6DecayFactor: w20 => decayFactorLocal(w20),
    fsrs6ForgettingCurve: (stability, elapsedDays, w20) => {
      const { decay, factor } = decayFactorLocal(w20);
      const ratio = q(q(elapsedDays) / q(stability));
      return q(Math.pow(q(1 + q(ratio * factor)), decay));
    },
    fsrs6NextInterval: (stability, desiredRetention, w20) => {
      if (!Number.isFinite(desiredRetention) || desiredRetention <= 0 || desiredRetention > 1) {
        throw new Error('目标留存率必须在 (0, 1] 区间内');
      }
      const { decay, factor } = decayFactorLocal(w20);
      const term = q(q(Math.pow(q(desiredRetention), q(1 / decay))) - 1);
      return q(q(q(stability) / factor) * term);
    },
    fsrs6Step: (weights, memory, elapsedDays, rating, enableShortTerm, retrievability) =>
      unwrapJni<RustMemoryState>(
        bridge.fsrs6StepJson(
          JSON.stringify({
            weights,
            memory: memory ?? null,
            elapsedDays,
            rating,
            enableShortTerm: enableShortTerm !== false,
            retrievability: retrievability ?? null,
          }),
        ),
      ),
    fsrs6Forward: (weights, history, initialState, enableShortTerm) =>
      unwrapJni<RustMemoryState[]>(
        bridge.fsrs6ForwardJson(
          JSON.stringify({
            weights,
            history,
            initialState: initialState ?? null,
            enableShortTerm: enableShortTerm !== false,
          }),
        ),
      ),
    fuzzDelta: fuzzDeltaLocal,
    fuzzBounds: fuzzBoundsLocal,
    constrainedFuzzBounds: constrainedLocal,
    minimumReviewFuzzInterval: (interval, previous, maximum) => {
      const rounded = Math.round(interval);
      const { upper } = constrainedLocal(interval, 1, maximum);
      if (rounded > previous) return previous + 1;
      if (previous <= upper) return previous;
      return 0;
    },
    stableRandom: seed => {
      let hash = 2166136261;
      for (let i = 0; i < seed.length; i++) {
        hash ^= seed.charCodeAt(i);
        hash = Math.imul(hash, 16777619) >>> 0;
      }
      const a = (hash + 1831565813) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), a | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    computeCmrrJson: (weights, maximumInterval, horizonDays) =>
      JSON.stringify(
        unwrapJni(
          bridge.computeCmrrJson(
            JSON.stringify({
              weights: weights ?? null,
              maximumInterval: maximumInterval ?? null,
              horizonDays: horizonDays ?? null,
            }),
          ),
        ),
      ),
    fsrs6ConvertCsvJson: () => {
      throw new Error('安卓 JNI 入口请直接调用 fsrs6OptimizeCsvJson');
    },
    fsrs6ComputeParametersJson: () => {
      throw new Error('安卓 JNI 入口请直接调用 fsrs6OptimizeCsvJson');
    },
    fsrs6EvaluateJson: () => {
      throw new Error('安卓 JNI 入口请直接调用 fsrs6OptimizeCsvJson');
    },
    fsrs6EvaluateSplitsJson: () => {
      throw new Error('安卓 JNI 入口请直接调用 fsrs6OptimizeCsvJson');
    },
    fsrs6CompareJson: () => {
      throw new Error('安卓 JNI 入口请直接调用 fsrs6OptimizeCsvJson');
    },
    fsrs6OptimizeCsvJson: inputJson => JSON.stringify(unwrapJni(bridge.optimizeFsrs6CsvJson(inputJson))),
    fsrs6RetentionReportJson: inputJson => JSON.stringify(unwrapJni(bridge.retentionReportJson(inputJson))),
    storageOpenJson: (dataDir, initIfEmpty) =>
      JSON.stringify(callStorage('open', undefined, { dataDir, initIfEmpty: initIfEmpty !== false })),
    storageClose: handle => callStorage<boolean>('close', handle),
    storageMobileCallJson: (handle, op, argsJson) =>
      JSON.stringify(callStorage(op, handle, JSON.parse(argsJson) as object)),
    storageInconsistentHistory: dataDir => callStorage<boolean>('inconsistentHistory', undefined, { dataDir }),
    storageInfoJson: handle => JSON.stringify(callStorage('info', handle)),
    storageAssertInvariantsJson: handle => JSON.stringify(callStorage('assertInvariants', handle)),
    storageAuditPlansJson: handle => JSON.stringify(callStorage('auditPlans', handle)),
    storageFtsSync: () => {
      throw new Error('安卓端 FTS 更新已由 cardSave/cardCreate 自动维护');
    },
    storageFtsDelete: () => {
      throw new Error('安卓端 FTS 删除由 Rust 存储事务自动维护');
    },
    storageFtsFlush: (handle, limit) => callStorage<number>('ftsFlush', handle, { limit: limit ?? null }),
    storageTreeOutlineJson: (handle, zone, nowMs) =>
      JSON.stringify(callStorage('treeOutline', handle, { zone, nowMs })),
    storageTreeChildrenJson: (handle, reqJson) =>
      JSON.stringify(callStorage('treeChildren', handle, JSON.parse(reqJson))),
    storageCardGetJson: (handle, id) => JSON.stringify(callStorage('cardGet', handle, { id })),
    storageCardSaveJson: (handle, reqJson) => JSON.stringify(callStorage('cardSave', handle, JSON.parse(reqJson))),
    storageCardCreateJson: (handle, reqJson) => JSON.stringify(callStorage('cardCreate', handle, JSON.parse(reqJson))),
    storageBrowseJson: (handle, reqJson) => JSON.stringify(callStorage('browse', handle, JSON.parse(reqJson))),
    storageReviewQueueJson: (handle, deckId, nowMs, limit) =>
      JSON.stringify(callStorage('reviewQueueHead', handle, { deckId: deckId ?? null, nowMs, limit: limit ?? 50 })),
    storageTodoQueueJson: (handle, folderId, nowMs, limit) =>
      JSON.stringify(callStorage('todoQueueHead', handle, { folderId: folderId ?? null, nowMs, limit: limit ?? 50 })),
    storageCommitReviewJson: (handle, reqJson) => {
      callStorage('commitReview', handle, JSON.parse(reqJson));
    },
    storageUndoReviewJson: (handle, reqJson) => callStorage<boolean>('undoReview', handle, JSON.parse(reqJson)),
    storageCommitTodoJson: (handle, reqJson) => {
      callStorage('commitTodo', handle, JSON.parse(reqJson));
    },
    storageUndoTodoJson: (handle, reqJson) => callStorage<boolean>('undoTodo', handle, JSON.parse(reqJson)),
    storageTrainingCursorJson: (handle, deckId, sinceMs, afterRowid, limit) =>
      JSON.stringify(
        callStorage('trainingCursor', handle, { deckId: deckId ?? null, sinceMs, afterRowid, limit: limit ?? 500 }),
      ),
    storageRescheduleBatchJson: (handle, updatesJson) =>
      callStorage<number>('rescheduleBatch', handle, { updates: JSON.parse(updatesJson) }),
    storageGraphJson: (handle, focusId, hops, maxNodes, maxEdges) =>
      JSON.stringify(
        callStorage('graph', handle, {
          focusId: focusId ?? null,
          hops: hops ?? 2,
          maxNodes: maxNodes ?? 200,
          maxEdges: maxEdges ?? 500,
        }),
      ),
    storageMigrateLegacySnapshotJson: (handle, snapshotJson) =>
      JSON.stringify(callStorage('migrateLegacySnapshot', handle, { snapshotJson })),
    storageBackupMain: (handle, destPath) => {
      callStorage('backupMain', handle, { destPath });
    },
    sqlOpen: () => {
      throw new Error('安卓端请使用高层 storageCallJson 语义接口');
    },
    sqlClose: () => false,
    sqlExec: () => {
      throw new Error('安卓端请使用高层 storageCallJson 语义接口');
    },
    sqlRunJson: () => {
      throw new Error('安卓端请使用高层 storageCallJson 语义接口');
    },
    sqlQueryJson: () => {
      throw new Error('安卓端请使用高层 storageCallJson 语义接口');
    },
    sqlInTransaction: () => false,
    syncDeviceProof: (passphrase, challenge, deviceId) =>
      callSync<string>('deviceProof', { passphrase, challenge, deviceId }),
    syncTokenV1: (passphrase, method, path, body) =>
      callSync<string>('syncTokenV1', { passphrase, method, path, body }),
    syncRequestTokenV2: (passphrase, method, path, body, timestamp, nonce) =>
      callSync<string>('requestTokenV2', { passphrase, method, path, body, timestamp, nonce }),
    syncSignedHeadersJson: (passphrase, method, path, body, nowMs, nonce) =>
      JSON.stringify(callSync('signedHeaders', { passphrase, method, path, body, nowMs, nonce: nonce ?? null })),
    syncVerifyRequestJson: inputJson => callSync<number>('verifyRequest', JSON.parse(inputJson)),
    syncCheckPeerJson: (peerJson, expectedVersion, localDeviceId, nowMs) =>
      callSync<boolean>('checkPeer', { peer: JSON.parse(peerJson), expectedVersion, localDeviceId, nowMs }),
    syncEventIdsDigest: idsJson => callSync<string>('eventIdsDigest', { ids: JSON.parse(idsJson) }),
    syncEventBucketsJson: idsJson => JSON.stringify(callSync('eventBuckets', { ids: JSON.parse(idsJson) })),
    syncDiffBucketsJson: (localJson, remoteJson) =>
      JSON.stringify(callSync('diffBuckets', { local: JSON.parse(localJson), remote: JSON.parse(remoteJson) })),
    syncEventDiffJson: (localIdsJson, remoteIdsJson) =>
      JSON.stringify(
        callSync('eventDiff', { localIds: JSON.parse(localIdsJson), remoteIds: JSON.parse(remoteIdsJson) }),
      ),
    syncMergeContentJson: reqJson => JSON.stringify(callSync('mergeContent', JSON.parse(reqJson))),
    syncSummarizeGapJson: (sharedId, localIndexId, localIdsJson, receiptsJson) =>
      JSON.stringify(
        callSync('summarizeGap', {
          sharedId,
          localIndexId,
          localIds: JSON.parse(localIdsJson),
          receipts: JSON.parse(receiptsJson),
        }),
      ),
    syncMergeGapReceiptJson: (existingJson, incomingJson) =>
      JSON.stringify(
        callSync('mergeGapReceipt', {
          existing: existingJson ? JSON.parse(existingJson) : null,
          incoming: JSON.parse(incomingJson),
        }),
      ),
    syncGapCountsJson: devicesJson =>
      JSON.stringify(callSync('gapCounts', { devices: JSON.parse(devicesJson) })),
    syncGapDiffJson: (localIndexId, remoteIndexId, localIdsJson, remoteIdsJson) =>
      JSON.stringify(
        callSync('gapDiff', {
          localIndexId,
          remoteIndexId,
          localIds: JSON.parse(localIdsJson),
          remoteIds: JSON.parse(remoteIdsJson),
        }),
      ),
    syncGroupForceCandidatesJson: entriesJson =>
      JSON.stringify(callSync('groupForceCandidates', { entries: JSON.parse(entriesJson) })),
    syncValidateForceConfirmationJson: (confirmationJson, acceptedJson) =>
      JSON.stringify(
        callSync('validateForceConfirmation', {
          confirmation: JSON.parse(confirmationJson),
          accepted: JSON.parse(acceptedJson),
        }),
      ),
    syncMergeSettingJson: (localJson, remoteJson) =>
      JSON.stringify(
        callSync('mergeSetting', {
          local: localJson ? JSON.parse(localJson) : null,
          remote: JSON.parse(remoteJson),
        }),
      ),
    syncRaceAddressesJson: (addressesJson, staggerMs, probeMs, budgetMs) =>
      JSON.stringify(
        callSync('raceAddresses', {
          addresses: JSON.parse(addressesJson),
          staggerMs: staggerMs ?? null,
          probeMs: probeMs ?? null,
          budgetMs: budgetMs ?? null,
        }),
      ),
    syncEncodeLanBeacon: beaconJson => callSync<string>('encodeLanBeacon', JSON.parse(beaconJson)),
    syncDecodeLanBeacon: payload => JSON.stringify(callSync('decodeLanBeacon', { payload })),
    syncAutoDelayMs: (consecutiveFailures, hasLocalDirty) =>
      callSync<number>('autoDelayMs', { consecutiveFailures, hasLocalDirty }),
    packagePackBackupJson: (sourceDir, destKnPath, libraryName) =>
      JSON.stringify(callSync('packBackup', { sourceDir, destKnPath, libraryName })),
    packageInspectJson: knPath => JSON.stringify(callSync('inspectPackage', { knPath })),
    packageImportV48Json: (knPath, targetDir) => JSON.stringify(callSync('importPackage', { knPath, targetDir })),
    packageRetentionPlanJson: (namesJson, currentName, retentionDays, keepLast) =>
      JSON.stringify(
        callSync('retentionPlan', {
          names: JSON.parse(namesJson),
          currentName,
          retentionDays,
          keepLast,
        }),
      ),
  };
}
