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
import { asStr, type WorkerActionHandler } from '../context';

export const SETTINGS_HANDLERS: { [key: string]: WorkerActionHandler } = {
  settingGet: (ctx, payload) => ctx.repository.getSetting(readSettingRead(payload).key),
  settingSet: (ctx, payload) => {
    const input = readSettingWrite(payload);
    ctx.repository.setSetting(input.key, input.value);
    return undefined;
  },
  asset: (ctx, _payload, body) => ctx.repository.getAsset(asStr(body.id)),
  importAsset: (ctx, payload) => ctx.ops.data.importAsset(readImportAsset(payload).path),
  preview: (ctx, _payload, body) => ctx.ops.data.imagePreview(asStr(body.id), body.bound as number | undefined),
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
