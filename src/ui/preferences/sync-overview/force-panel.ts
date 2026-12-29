/** 在设备请求中提示恢复差异，按当前库加载强制同步详情和操作历史。 */
import { t } from '../../../core/i18n';
import type { LibraryRegistry, LibraryShare, SyncState } from '../../../core/model';
import { actionButton, el, item, timestamp } from './index';

type Inspection = Awaited<ReturnType<typeof window.syncOverview.inspectForceSync>>;

function describe(conflict: Inspection['conflict']) {
  if (!conflict) return t('整库恢复记录不一致，请前往强制同步界面核对。');
  if (!conflict.at || !Number.isFinite(new Date(conflict.at).getTime()))
    return t('{0} 进行过强制同步（时间未知），请前往强制同步界面确认。', conflict.peerName);
  return t('{0} 于 {1} 进行过一次强制同步，请前往强制同步界面确认。', conflict.peerName, timestamp(conflict.at));
}

export function mountForcePanel(updateHeader: () => void) {
  const requests = el('forceRequestList');
  const notice = el('forceNotice');
  const history = el('forceHistory');
  let current = '';
  let signature = '';
  let revision = 0;
  let blocked = false;
  function remind(id: string, text: string) {
    const card = item('div', '', 'request-card');
    const meta = item('div', '', 'request-meta');
    meta.append(item('b', t('待确认强制同步')), item('span', text));
    card.append(
      meta,
      actionButton(t('前往确认'), () => {
        if (id === current) document.dispatchEvent(new CustomEvent('open-force-tab', { detail: id }));
      }),
    );
    requests.replaceChildren(card);
    updateHeader();
  }
  async function inspect(id: string, panel: boolean) {
    const ticket = ++revision;
    if (panel) {
      notice.textContent = '';
      el('runForce').textContent = t('强制同步');
      history.textContent = '…';
      if (id !== current) {
        history.textContent = t('仅支持对当前打开的资料库执行强制同步。');
        return;
      }
    }
    try {
      const info = await window.syncOverview.inspectForceSync(id);
      if (ticket !== revision || current !== id) return;
      const message = describe(info.conflict);
      if (blocked || info.conflict) remind(id, message);
      if (!panel) return;
      notice.textContent = info.inspectionError || (info.conflict
        ? t('强制同步冲突') + ' · ' + info.conflict.peerName + ' · ' + timestamp(info.conflict.at, t('未知'))
        : blocked
          ? t('部分设备的恢复记录不同')
          : '');
      if (info.conflict) el('runForce').textContent = t('前往确认');
      history.replaceChildren(
        ...(info.history ?? []).map(row => {
          const card = item('div', '', 'adv-card');
          card.append(
            item('strong', `${timestamp(row.at)} · ${row.device}`),
            item('div', `${row.direction} · ${row.result}`),
          );
          if (row.backup) card.append(item('small', t('存档：{0}', row.backup)));
          return card;
        }),
      );
      if (!history.childElementCount) history.textContent = t('暂无强制同步历史。');
    } catch {
      if (panel && ticket === revision) history.textContent = t('同步状态不可用');
    }
  }
  document.addEventListener('force-tab', event => void inspect((event as CustomEvent<string>).detail, true));
  return (registry: LibraryRegistry, state: SyncState, shares: LibraryShare[]) => {
    const id = registry.libraries.find(entry => entry.id === registry.activeId)?.sharedId ?? '';
    const checks = state.status.restoreChecks;
    const peers =
      checks?.sharedId === id
        ? checks.peers.filter(
            p =>
              !p.matched &&
              shares.some(
                row =>
                  row.sharedId === id &&
                  row.inviteId === p.inviteId &&
                  row.deviceId === p.deviceId &&
                  row.status === 'accepted' &&
                  !row.queued,
              ),
          )
        : [];
    const next = JSON.stringify([
      id,
      checks?.generation,
      peers.map(p => p.inviteId),
      state.paused,
      state.config.enabled,
    ]);
    if (signature === next) return;
    signature = next;
    current = id;
    revision++;
    blocked = !!peers.length;
    requests.replaceChildren();
    updateHeader();
    if (blocked) {
      remind(id, describe(undefined));
      void inspect(id, false);
    }
  };
}
