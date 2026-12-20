/** 当前资料库本次回溯的设备核对记录。 */
export interface RestoreChecks {
  sharedId: string;
  generation: string | null;
  peers: { deviceId: string; inviteId: string; matched: boolean; at: number }[];
}

export type RestoreLine = { generation: string; parents: (string | null)[]; source: string; uses: number };
export type RestoreOffer = RestoreLine & { sharedId: string; size: number; digest: string; force?: true };
export type RestoreBlock = { offer: RestoreOffer; bytes: string };
export type RestoreChannel = {
  read: (sharedId: string, generation: string, from: string | null, offset: number) => Promise<RestoreBlock | null>;
  receive: (
    sharedId: string,
    from: string | null,
    read: (offset: number) => Promise<RestoreBlock | null>,
    check: (commit?: boolean) => void,
  ) => Promise<boolean>;
};
