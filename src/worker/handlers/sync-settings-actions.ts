/** 设置同步动作：导出、接收、冲突列表与裁决。 */
import { readSyncSettingsResolve } from '../../data/contracts';
import type { UnknownObject } from '../../data/contracts';
import { receiveSettings } from './whole-settings';

type SettingsRepo = Pick<
  import('../../data/database').Repository,
  | 'deckSync'
  | 'readGlobalSnapshot'
  | 'exportSyncedSettings'
  | 'receiveSyncedSettings'
  | 'listSettingsConflicts'
  | 'resolveSettingsConflict'
>;
type SettingsCtx = {
  readonly repository: SettingsRepo;
  readonly study: { applySyncedSettings: import('../../study/study').StudyService['applySyncedSettings'] };
};

export const SETTINGS_HANDLERS = {
  syncSettingsExport: (ctx: SettingsCtx, _payload: unknown, body: UnknownObject) =>
    body.deckSettings === 1
      ? ctx.repository.deckSync.snapshots(body.deviceId ? String(body.deviceId) : undefined)
      : body.complete === true
        ? ctx.repository.readGlobalSnapshot(typeof body.deviceId === 'string' ? body.deviceId : '')
        : ctx.repository.exportSyncedSettings(body.deviceId ? String(body.deviceId) : undefined),
  syncSettingsReceive: (ctx: SettingsCtx, _payload: unknown, body: UnknownObject) =>
    ctx.study.applySyncedSettings(
      () => receiveSettings(ctx.repository as Parameters<typeof receiveSettings>[0], body),
      received => received.applied.length > 0,
    ),
  syncSettingsConflicts: (ctx: SettingsCtx) => ctx.repository.listSettingsConflicts(),
  syncSettingsResolve: async (ctx: SettingsCtx, payload: unknown) => {
    const input = readSyncSettingsResolve(payload);
    return ctx.study.applySyncedSettings(
      () => ctx.repository.resolveSettingsConflict(input.key, input.choice, Date.now(), input.deviceId),
      () => true,
    );
  },
};
