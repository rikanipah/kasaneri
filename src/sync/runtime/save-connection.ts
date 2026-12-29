/** 设备身份只写本机状态；库级同步开关和旧地址仍交 Worker 事务处理。 */
import { t } from '../../core/i18n';
import type { SyncIpcContext } from './ipc-bridge';
import type { SyncConfigState } from './state-store';

export async function saveConnection(ctx: SyncIpcContext, config: SyncConfigState, name: string, passphrase: string) {
  const store = ctx.database.deviceProfile;
  if (!store) {
    await ctx.database.call('syncSaveSettings', {
      config,
      secret: { pass: Buffer.from(passphrase, 'utf8').toString('base64') },
      name,
    });
    return;
  }
  const previous = store.read();
  if (!previous) throw Error(t('设备同步配置保存结果待核实。'));
  const changed = previous.name !== name || previous.port !== config.port || previous.passphrase !== passphrase;
  if (changed) store.write({ name, passphrase, port: config.port });
  try {
    // 不把全局口令写回任何资料库，也不在库中保留旧口令副本。
    await ctx.database.call('syncSaveSettings', { config, secret: { pass: '' }, name });
  } catch (error) {
    if (changed) {
      try {
        store.write(previous);
      } catch {
        throw Error(t('设备同步配置保存结果待核实。'), { cause: error });
      }
    }
    throw error;
  }
}
