/** 强制同步候选归组与确认绑定：语义由共享 Rust 核心执行，本层只做结构适配与错误展示。 */
import { t } from '../../core/i18n';
import { rustSync } from '../rust-sync-client';

import type { ForceEvidence, ForceLineage } from '../../core/model';

export type ForceSource = ForceEvidence & {
  localLineage?: ForceLineage;
  parents?: ForceLineage['parents'];
  peerDeviceId: string;
  deviceName: string;
  peerName: string;
  online: boolean;
  digest?: string;
  at?: number;
};
export type ForceConflict = {
  generation: string;
  peerName: string;
  peerDeviceId?: string;
  online: boolean;
  digest?: string;
  at?: number;
  sources: ForceSource[];
};

export function groupForceConflicts(perDevice: Map<string, ForceSource & { generation: string }>) {
  const entries = [...perDevice.values()];
  return rustSync.groupForceCandidates<{ conflicts: ForceConflict[]; conflict?: ForceConflict }>(entries);
}

export function validateForceConfirmation(
  confirmation: unknown,
  accepted: readonly { deviceId: string; inviteId: string }[],
) {
  if (!confirmation || typeof confirmation !== 'object') return undefined;
  let result: { valid: boolean; reason: string; generation?: string; digest?: string; peerDeviceId?: string };
  try {
    result = rustSync.validateForceConfirmation(confirmation, accepted);
  } catch {
    throw Error(t('所选基准已变化，请重新核对。'));
  }
  if (!result.valid) {
    throw Error(result.reason === 'targetsChanged' ? t('共享状态已改变，请刷新。') : t('所选基准已变化，请重新核对。'));
  }
  return {
    generation: result.generation as string,
    digest: result.digest as string,
    peerDeviceId: result.peerDeviceId as string,
  };
}
