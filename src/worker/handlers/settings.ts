/** Worker 设置键值、附件管理与关闭动作处理器。 */
import { retentionValue, validArchiveDayStart } from '../../core/setting-access';
import { join } from 'node:path';
import {
  readAssetTrashId,
  readAssetTrashLimit,
  readImportAsset,
  readSettingRead,
  readSettingWrite,
  validateAssetTrashEmpty,
} from '../../data/contracts';
import { imagePreview } from '../../data/image-preview';
import { importAsset } from '../../data/transfer';
import { asStr, type WorkerAccess, type WorkerHandlers, type WorkerActionHandler } from '../context';
import { resolveReadingPointPatchNames } from '../../data/repositories';
import { withReadingPointSave } from '../../sync/content-sync';
import { invalidStudyRequest } from '../../data/contracts';

type SettingActions = {
  settingGet: WorkerActionHandler<{
    readonly repository: { getSetting(key: ReturnType<typeof readSettingRead>['key']): unknown };
  }>;
  settingSet: WorkerActionHandler<
    WorkerAccess<{ points: 'save' }> & {
      readonly repository: { setSetting(key: ReturnType<typeof readSettingWrite>['key'], value: unknown): void };
    }
  >;
};

export const SETTINGS_HANDLERS: SettingActions &
  WorkerHandlers<{
    asset: { repository: 'getAsset' };
    preview: { repository: 'getAsset' | 'dataDir' };
    assetUsage: { repository: 'assetUsage' | 'dataDir' };
    assetTrashUnused: { repository: 'trashUnusedAssets' };
    assetTrashList: { repository: 'trashedAssets' };
    assetRestore: { repository: 'restoreAsset' };
    assetPurge: { repository: 'purgeTrashedAsset' };
    close: { ops: 'close' };
  }> & { importAsset: WorkerActionHandler<{ readonly repository: Parameters<typeof importAsset>[0] }> } = {
  settingGet: (ctx, payload) => ctx.repository.getSetting(readSettingRead(payload).key),
  settingSet: (ctx, payload, body) => {
    const input = readSettingWrite(payload);
    if (input.key === 'archiveDayStartMinutes' && !validArchiveDayStart(input.value)) invalidStudyRequest();
    if (
      (input.key === 'snapshotHours' || input.key === 'archiveDays' || input.key === 'protectionCount') &&
      retentionValue(input.key, input.value) !== input.value
    )
      invalidStudyRequest();
    if (input.key === 'diaryFolder') {
      const { value } = input;
      if (!value || typeof value !== 'object' || Array.isArray(value) || !('folderId' in value)) invalidStudyRequest();
      const { folderId } = value;
      if (typeof folderId !== 'string' || (folderId && ctx.repository.getNode(folderId)?.kind !== 'folder'))
        invalidStudyRequest();
      return ctx.repository.setSetting(input.key, { folderId });
    }
    if (input.key.startsWith('cardReadingPoints:')) {
      const id = input.key.slice('cardReadingPoints:'.length);
      const value = resolveReadingPointPatchNames(input.value, body.before);
      withReadingPointSave(ctx.repository, id, () => undefined, {
        value,
        revision: body.revision,
        before: body.before,
      });
      if (value !== input.value && Array.isArray(value)) return { pointNames: value.map(point => point.name) };
      return undefined;
    }
    ctx.repository.setSetting(input.key, input.value);
    return undefined;
  },
  asset: (ctx, _payload, body) => ctx.repository.getAsset(asStr(body.id)),
  importAsset: (ctx, payload) => importAsset(ctx.repository, readImportAsset(payload).path),
  preview: (ctx, _payload, body) => imagePreview(ctx.repository, asStr(body.id), body.bound as number | undefined),
  assetUsage: (ctx, payload) => ({
    ...ctx.repository.assetUsage(readAssetTrashLimit(payload)),
    dir: join(ctx.repository.dataDir, 'assets'),
  }),
  assetTrashUnused: (ctx, payload) => {
    validateAssetTrashEmpty(payload);
    return ctx.repository.trashUnusedAssets();
  },
  assetTrashList: (ctx, payload) => {
    validateAssetTrashEmpty(payload);
    return ctx.repository.trashedAssets();
  },
  assetRestore: (ctx, payload) => ctx.repository.restoreAsset(readAssetTrashId(payload)),
  assetPurge: (ctx, payload) => ctx.repository.purgeTrashedAsset(readAssetTrashId(payload)),
  close: ctx => {
    ctx.ops.close();
    return true;
  },
};
