/** 当前资料库本次回溯的设备核对记录。 */
export interface RestoreChecks {
  sharedId: string;
  generation: string | null;
  peers: { deviceId: string; inviteId: string; matched: boolean; at: number }[];
}

export type RestoreLine = { generation: string; parents: (string | null)[]; source: string; uses: number };
export type RestoreOffer = RestoreLine & {
  sharedId: string;
  size: number;
  digest: string;
  force?: true;
  initiatorName?: string;
  createdAt?: number;
};
export type RestoreBlock = { offer: RestoreOffer; bytes: string; reuse?: string };
export type ForceAdoptConfirmation = {
  peerDeviceId: string;
  generation: string;
  digest: string;
  localRevision?: string;
  targets?: { id: string; grant: string }[];
};
export type ForceLineage = Pick<RestoreLine, 'generation' | 'parents'>;
export type ForceEvidence = {
  relation?: 'same' | 'localAhead' | 'remoteAhead' | 'sharedAncestors' | 'unknown';
  commonGenerations?: string[];
};
export type ForceInspection = {
  inspectionError?: string;
  targets: { name: string; id: string; grant: string }[];
  history?: { at: number; device: string; direction: string; result: string; backup?: string }[];
  globalPaused: boolean;
  conflict?: {
    generation: string;
    peerName: string;
    peerDeviceId?: string;
    at?: number;
    online: boolean;
    digest?: string;
  };
  conflicts?: {
    generation: string;
    peerName: string;
    peerDeviceId?: string;
    at?: number;
    online: boolean;
    digest?: string;
    sources: (ForceEvidence & { peerDeviceId: string; deviceName: string; online: boolean; at?: number; digest?: string })[];
  }[];
  binding?: {
    sharedId: string;
    localGen: string | null;
    localRevision?: string;
    targets: { id: string; grant: string }[];
  };
};
export type ForceForkInfo = {
  sharedId: string;
  generation: string;
  peerName?: string;
  peerDeviceId?: string;
  at?: number;
};
export type RestoreChannel = {
  lineage?: (sharedId: string) => Promise<ForceLineage | undefined>;
  forkWarning?: (sharedId: string) => string | undefined;
  forkInfo?: (sharedId: string) => ForceForkInfo | undefined;
  read: (
    sharedId: string,
    generation: string,
    from: string | null,
    offset: number,
    peer?: {
      forceParents: unknown;
      knownBlock?: string;
      permitted: () => boolean;
      inspect?: boolean;
      adopt?: boolean;
      peerDeviceId?: string;
      peerName?: string;
    },
  ) => Promise<RestoreBlock | null>;
  receive: (
    sharedId: string,
    from: string | null,
    read: (offset: number, forceParents?: RestoreLine['parents'], adopt?: boolean, knownBlock?: string) => Promise<RestoreBlock | null>,
    check: (commit?: boolean) => void,
    options?: { adopt?: boolean; peerDeviceId?: string; peerName?: string },
  ) => Promise<boolean>;
};
