/** 同步请求在校验前的可选字段。 */
export type SyncRequest = Partial<
  Record<
    | 'exchange'
    | 'challenge'
    | 'deviceId'
    | 'name'
    | 'port'
    | 'peer'
    | 'version'
    | 'priorityScale'
    | 'indexId'
    | 'seq'
    | 'since'
    | 'after'
    | 'id'
    | 'offset'
    | 'ids'
    | 'opIndex'
    | 'sinceSeq'
    | 'limit'
    | 'ops'
    | 'opSeq'
    | 'snapshots'
    | 'deckSettings'
    | 'pushOnly'
    | 'studyChanges'
    | 'eventReceipts'
    | 'discardReceipts'
    | 'knownDigest'
    | 'requestBuckets'
    | 'knownBuckets'
    | 'decisions'
    | 'choiceRounds',
    unknown
  >
>;
