/** 排程冲突按需读取对端当前学习历史：只从已保存冲突记录反查来源，全程复核配对、共享授权与身份。 */
import { t } from '../../core/i18n';
import type { CardInfoHistoryRow } from '../../core/model';
import { isTodoPriorityScale } from '../../core/priority-queue';
import {
  CARD_HISTORY_PATH,
  libraryDeclaration,
  readCardHistoryPage,
  restoreNotice,
  syncPeerPost,
} from '../auth-transport';
import { isConflictFile, type StoredScheduleConflict } from '../conflicts';
import { verifyDevice } from './device-pairing';
import { canTransfer, shareRoute } from './library-sharing';
import type { RuntimeState } from './state-store';

export type PeerCardHistoryInput = { file: string; offset: number };
export type PeerCardHistoryPage = { history: CardInfoHistoryRow[]; total: number };

export type PeerCardHistoryIo = {
  verifyDevice: typeof verifyDevice;
  syncPeerPost: typeof syncPeerPost;
  libraryDeclaration: typeof libraryDeclaration;
};

type PeerRequestBody = {
  deviceId?: string;
  name?: string;
  port?: number;
  id?: string;
  category?: 'review' | 'todo';
  offset?: number;
  version?: string;
  priorityScale?: unknown;
  restoreGeneration?: unknown;
};

const defaultIo: PeerCardHistoryIo = { verifyDevice, syncPeerPost, libraryDeclaration };
const PEER_HISTORY_TIMEOUT_MS = 15_000;

/** 渲染层只能提交已保存的冲突文件名与非负分页偏移，不能指定地址、设备或卡号。 */
export function readPeerCardHistoryInput(input: unknown): PeerCardHistoryInput {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error(t('无效请求。'));
  const { file, offset } = input as { file?: unknown; offset?: unknown };
  if (Object.keys(input).some(k => k !== 'file' && k !== 'offset') || !isConflictFile(file))
    throw Error(t('无效请求。'));
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) throw Error(t('无效请求。'));
  return { file, offset };
}

/** 与排程冲突分类同口径：待办阅读为 todo，其余为 review。 */
function conflictCategory(record: StoredScheduleConflict): 'review' | 'todo' {
  const detail = record.detail as { incoming?: { kind?: string }; local?: { kind?: string } } | undefined;
  const kind = detail?.incoming?.kind ?? detail?.local?.kind;
  return kind === 'reading' ? 'todo' : 'review';
}

/**
 * 读取对端当前学习历史的一页。
 * 任一步缺少已配对设备、已接受共享、未暂停的同步开关或身份核对时立即抛错，绝不发出网络请求。
 */
export async function requestPeerCardHistory(
  state: RuntimeState,
  input: unknown,
  io: Partial<PeerCardHistoryIo> = {},
): Promise<PeerCardHistoryPage> {
  const { file, offset } = readPeerCardHistoryInput(input);
  const records = await state.deps.call<StoredScheduleConflict[]>('syncConflictRecords', {});
  if (!Array.isArray(records)) throw Error(t('冲突记录读取失败。'));
  const record = records.find(item => item?.file === file && !item.archived);
  if (!record || !record.detail) throw Error(t('冲突记录不存在或已处理。'));
  const nodeId = typeof record.detail.nodeId === 'string' ? record.detail.nodeId : '';
  if (!nodeId) throw Error(t('冲突记录缺少卡片编号。'));
  const peerDeviceId = typeof record.peerDeviceId === 'string' ? record.peerDeviceId.trim().toLowerCase() : '';
  if (!peerDeviceId) throw Error(t('无法确定对端设备，不能按需获取对端当前学习历史。'));
  if (peerDeviceId === state.deviceId) throw Error(t('无法确定对端设备，不能按需获取对端当前学习历史。'));
  const device = state.devices.list().find(item => item.deviceId === peerDeviceId);
  if (!device) throw Error(t('对端设备未配对或已移除。'));
  if (device.paused) throw Error(t('对端设备已暂停。'));
  if (!state.deps.contentSync) throw Error(t('当前资料库未启用卡片内容同步，不能获取对端当前学习历史。'));
  const grant = () => {
    if (state.deps.isGlobalPaused?.()) return undefined;
    try {
      const route = shareRoute(state, peerDeviceId);
      if (!route) return undefined;
      const grantRoute = { ...route, deviceId: route.targetId, targetId: route.deviceId };
      return canTransfer(state, grantRoute) ? route : undefined;
    } catch {
      return undefined;
    }
  };
  const route = grant();
  if (!route) throw Error(t('本库未与对端共享或同步已暂停，不能获取对端当前学习历史。'));
  const address = device.lastAddress;
  const passphrase = state.passphrase;
  const localVersion = state.deps.getVersion();
  const { verifyDevice: verify, syncPeerPost: postPeer, libraryDeclaration: declare } = { ...defaultIo, ...io };
  const declaration = state.deps.requirePriorityScale ? await declare(state.deps.call) : undefined;
  if (state.deps.requirePriorityScale && (!localVersion || !isTodoPriorityScale(declaration?.priorityScale)))
    throw Error(t('已暂停') + ' · priorityScale');
  // 授权、配对、暂停、口令与地址绑定在请求前、请求中与返回前都必须保持同一授权。
  const stillAllowed = () => {
    const current = grant();
    const paired = state.devices.list().find(item => item.deviceId === peerDeviceId);
    return Boolean(
      current &&
        current.inviteId === route.inviteId &&
        paired &&
        !paired.paused &&
        paired.lastAddress === address &&
        state.passphrase === passphrase,
    );
  };
  const signal = AbortSignal.timeout(PEER_HISTORY_TIMEOUT_MS);
  if (!stillAllowed()) throw Error(t('共享状态已改变，请刷新。'));
  await verify(address, peerDeviceId, passphrase, signal, route);
  if (!stillAllowed()) throw Error(t('共享状态已改变，请刷新。'));
  const send = postPeer(address, passphrase);
  const post = (path: string, body: PeerRequestBody) => {
    if (!stillAllowed()) throw Error(t('共享状态已改变，请刷新。'));
    const data: PeerRequestBody = declaration ? { ...body, version: localVersion, ...declaration } : body;
    return send(path, { share: route, data }, signal);
  };
  const ping = await post('/sync/ping', {
    deviceId: state.deviceId,
    name: state.deviceName,
    port: state.config.port,
  });
  if (!ping || typeof ping !== 'object' || ping.deviceId !== peerDeviceId)
    throw Error(t('设备标识与对端不匹配，已拒绝连接。'));
  if (ping.restoreGeneration !== declaration?.restoreGeneration) throw Error(restoreNotice());
  if (declaration && ping.priorityScale !== declaration.priorityScale) throw Error(t('对端版本不一致'));
  if (ping.cardHistory !== 1) throw Error(t('对端版本不支持按需获取当前学习历史。'));
  const raw = await post(CARD_HISTORY_PATH, { id: nodeId, category: conflictCategory(record), offset });
  if (!stillAllowed()) throw Error(t('共享状态已改变，请刷新。'));
  return readCardHistoryPage(raw);
}
