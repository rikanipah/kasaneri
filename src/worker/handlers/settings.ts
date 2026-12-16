/** Worker 设置键值、附件管理与关闭动作处理器。 */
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
import { asStr, type WorkerActionHandler } from '../context';
import { withReadingPointSave } from '../../sync/content-sync';
import { invalidStudyRequest } from '../../data/contracts';

export const SETTINGS_HANDLERS: { [key: string]: WorkerActionHandler } = {
  settingGet: (ctx, payload) => ctx.repository.getSetting(readSettingRead(payload).key),
  settingSet: (ctx, payload, body) => {
    const input = readSettingWrite(payload);
    if (/^(syncPointHistoryV1|kindPointMove):/.test(input.key)) invalidStudyRequest();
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
      return withReadingPointSave(ctx.repository, id, () => undefined, {
        value: input.value,
        revision: body.revision,
        before: body.before,
      });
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
