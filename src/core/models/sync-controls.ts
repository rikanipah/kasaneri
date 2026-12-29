/** 管理窗口仅可调用同步面板实际所需的操作。 */
import type { ReadingBridge } from './host';
export type SyncControls = Pick<
  ReadingBridge,
  | 'librariesList'
  | 'librariesSetSync'
  | 'syncConfigure'
  | 'syncNow'
  | 'syncFullContent'
  | 'syncStatus'
  | 'syncTestPeer'
  | 'syncClearRatings'
  | 'syncChooseRatings'
  | 'syncConflicts'
  | 'syncPointIssues'
  | 'syncConflictHistory'
  | 'syncResolveConflict'
  | 'syncSettingsConflicts'
  | 'syncResolveSettingsConflict'
>;
export type LibraryConflicts = Pick<
  SyncControls,
  | 'syncConflicts'
  | 'syncPointIssues'
  | 'syncConflictHistory'
  | 'syncClearRatings'
  | 'syncChooseRatings'
  | 'syncResolveConflict'
  | 'syncSettingsConflicts'
  | 'syncResolveSettingsConflict'
>;
declare global {
  interface Window {
    syncControls?: SyncControls;
  }
}

export interface LibraryShare {
  sharedId: string;
  deviceId: string;
  inviteId: string;
  name: string;
  direction: 'in' | 'out';
  status: 'pending' | 'accepted' | 'rejected' | 'revoked';
  queued: boolean;
}
export type ShareRoute = Pick<LibraryShare, 'sharedId' | 'deviceId' | 'inviteId'> & { targetId: string };
export type ShareCommand =
  | { action: 'list' | 'retry' }
  | { action: 'invite'; sharedId: string; deviceId: string; expectVacant?: boolean; activate?: boolean }
  | { action: 'accept'; inviteId: string; name: string; existingId?: string }
  | { action: 'reject' | 'revoke'; inviteId: string; expected?: LibraryShare['status'] };

export interface LibrarySyncRow {
  clearCountsUnknown?: boolean;
  clearPending?: number;
  clearDisputes?: number;
  clearRatings?: number;
  canRescan?: boolean;
  paused?: boolean;
  libraryId: string;
  sharedId: string;
  phase: 'disabled' | 'pending' | 'paused' | 'offline' | 'syncing' | 'complete' | 'failed';
  lastOk?: number;
  lastOkPeer?: string;
  syncStep?: number;
  transfers?: number;
  incomingChecks?: number;
  pendingBytes?: number;
  pendingCount?: number;
  error?: string;
  running?: boolean;
  conflicts?: number;
}
