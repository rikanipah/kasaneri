/** 强制同步确认弹窗与实时分阶段进度条控制器。 */
import { t } from '../../../core/i18n';
import type { ForceSyncProgress } from '../../../core/model';
import { el, timestamp } from './index';

export function bindForceModal(
  parentModal: HTMLDialogElement,
  getContext: () => { sharedId: string } | undefined,
  isSaving: () => boolean,
) {
  const forceModal = document.querySelector<HTMLDialogElement>('#forceConfirmModal')!;
  const forceBtn = el('runForce') as HTMLButtonElement;
  const forceModalConfirm = el('forceModalConfirm') as HTMLButtonElement;
  const forceModalAdopt = el('forceModalAdopt') as HTMLButtonElement;
  const forceModalCancel = el('forceModalCancel') as HTMLButtonElement;
  const progressBox = el('forceModalProgressBox');
  const stageEl = el('forceModalStage');
  const pctEl = el('forceModalPct');
  const progressBar = el('forceModalProgress') as HTMLProgressElement;
  const subEl = el('forceModalSub');

  el('forceTitle').textContent = t('强制同步');
  el('forceHint').textContent = t('同步将以此端为准强制同步其他端');
  forceBtn.textContent = t('强制同步');
  forceModalCancel.textContent = t('取消');

  let forceBusy = false;
  let adoptAllowed = false;
  forceModal.oncancel = event => {
    if (forceBusy) event.preventDefault();
  };
  forceModalCancel.onclick = () => {
    if (!forceBusy) forceModal.close();
  };
  // 资料库弹窗被关闭或切换时，放弃尚未执行的确认，避免把旧库信息用于新库。
  parentModal.addEventListener('close', () => {
    if (!forceBusy && forceModal.open) forceModal.close();
  });

  forceBtn.onclick = async () => {
    const ctx = getContext();
    if (isSaving() || forceBusy || !ctx) return;
    const { sharedId } = ctx;
    const stillCurrent = () => parentModal.open && !isSaving() && getContext()?.sharedId === sharedId;
    forceBusy = true;
    forceBtn.disabled = true;
    el('libError').textContent = '';
    el('forceModalError').textContent = '';
    progressBox.hidden = true;
    try {
      const info = await window.syncOverview.inspectForceSync(sharedId);
      // 检查期间可能已切库或关闭资料库弹窗，旧库结果不得继续用于确认。
      if (!stillCurrent()) {
        if (parentModal.open) el('libError').textContent = t('资料库正在切换。');
        return;
      }
      if (info.inspectionError) {
        el('libError').textContent = info.inspectionError;
        return;
      }
      if (!info.targets.length) {
        el('libError').textContent = t('当前库没有已接受共享的设备。');
        return;
      }
      const targetNames = info.targets.map(row => row.name).join('、');
      const { conflict, globalPaused } = info;
      const pauseNote = globalPaused
        ? t('当前处于全局暂停，确认后将先记录本次强制同步基准，点击「恢复同步」后生效；各端覆盖前均会自动存档。')
        : t(
            '确认后本机将重新加载并以此端数据同步至在线设备，未连接设备将在下次连接时优先同步此次记录的数据；各端覆盖前均会自动存档。',
          );
      adoptAllowed = false;
      let candidateGenerations: string[] = [];
      if (conflict) {
        const peer = conflict.peerName;
        const when = timestamp(conflict.at, '');
        const candidates = info.conflicts?.length ? info.conflicts : [{ ...conflict, sources: [] }];
        candidateGenerations = candidates.map(row => row.generation);
        el('forceModalTitle').textContent = t('强制同步冲突');
        el('forceModalMessage').textContent = when
          ? t('{0} 于 {1} 做过强制同步，请选择以哪一端为准。', peer, when)
          : t('{0} 做过强制同步（时间未知），请选择以哪一端为准。', peer);
        const lines = [
          `${t('目标设备')}：${targetNames}`,
          ...candidates.map(row => {
            const names = (row.sources ?? [])
              .map(source => source.deviceName || source.peerDeviceId)
              .filter(Boolean)
              .join('、');
            const stamp = timestamp(row.at, t('未知'));
            return `${row.peerName}${names && names !== row.peerName ? `（${names}）` : ''} · ${stamp} · ${row.generation.slice(0, 12)}${row.online ? '' : ` · ${t('离线')}`}`;
          }),
          t('以此端为准：用本机当前数据覆盖 {0}，本机将重新加载；未连接设备将在下次连接时优先同步。', targetNames),
          ...(candidates.some(row => row.generation === conflict.generation && row.sources?.some(source =>
            source.peerDeviceId === conflict.peerDeviceId && source.relation === 'localAhead'))
            ? [t('对端仍在旧基准，选择对端将回退本机数据。')] : []),
          t('以对端为准：下载 {0} 的强制同步数据替换本机当前资料库。', peer),
          t('无论选择哪一方，覆盖前都会自动存档。'),
        ];
        if (globalPaused) {
          lines.push(
            t(
              '当前处于全局暂停：以此端为准将先记录本次强制同步基准，点击「恢复同步」后生效；以对端为准需先点击「恢复同步」。',
            ),
          );
          adoptAllowed = false;
        } else if (conflict.online && conflict.digest && info.binding?.localRevision) {
          adoptAllowed = true;
        } else {
          adoptAllowed = false;
        }
        el('forceModalDetail').textContent = lines.join('\n');
        forceModalConfirm.textContent = t('以此端为准');
        forceModalAdopt.textContent = t('以对端为准');
        forceModalAdopt.hidden = false;
        forceModalAdopt.disabled = !adoptAllowed;
      } else {
        el('forceModalTitle').textContent = t('强制同步');
        el('forceModalMessage').textContent = t('这会覆盖其他端的对应资料库，是否进行？');
        el('forceModalDetail').textContent = `${t('目标设备')}：${targetNames}\n${pauseNote}`;
        forceModalConfirm.textContent = t('确认');
        forceModalAdopt.hidden = true;
        forceModalAdopt.disabled = false;
      }

      const runModalAction = async (initialStage: string, fn: () => Promise<unknown>) => {
        if (forceBusy) return;
        if (!stillCurrent()) {
          forceModal.close();
          if (parentModal.open) el('libError').textContent = t('资料库正在切换。');
          return;
        }
        forceBusy = true;
        forceModalConfirm.disabled = forceModalAdopt.disabled = forceModalCancel.disabled = true;
        el('forceModalError').textContent = '';
        progressBox.hidden = false;
        let currentStage = initialStage;
        let currentDetail = '';
        let currentPct = 5;
        const startedAt = Date.now();
        const renderProgress = () => {
          const sec = Math.floor((Date.now() - startedAt) / 1000);
          stageEl.textContent = currentStage;
          pctEl.textContent = `${currentPct}%`;
          progressBar.value = currentPct;
          subEl.textContent = [currentDetail, sec > 0 ? `${sec}s` : ''].filter(Boolean).join(' · ');
        };
        renderProgress();
        const offProgress = window.syncOverview.onForceProgress?.((p: ForceSyncProgress) => {
          if (p.sharedId && p.sharedId !== sharedId) return;
          currentStage = p.stage || currentStage;
          currentDetail = p.detail ?? '';
          if (typeof p.percent === 'number' && Number.isFinite(p.percent)) {
            currentPct = Math.max(currentPct, Math.min(100, Math.round(p.percent)));
          }
          renderProgress();
        });
        const timer = window.setInterval(renderProgress, 500);
        try {
          await fn();
          currentPct = 100;
          renderProgress();
          forceModal.close();
          parentModal.close();
        } catch (error) {
          progressBox.hidden = true;
          el('forceModalError').textContent = String(error).split('Error: ').pop() || String(error);
        } finally {
          offProgress?.();
          window.clearInterval(timer);
          forceBusy = false;
          forceModalConfirm.disabled = forceModalCancel.disabled = false;
          forceModalAdopt.disabled = !adoptAllowed;
        }
      };

      forceModalConfirm.onclick = () =>
        void runModalAction(t('操作前自动存档…'), () =>
          window.syncOverview.executeForceSync(sharedId, candidateGenerations.length ? candidateGenerations : undefined),
        );
      forceModalAdopt.onclick = () => {
        if (!adoptAllowed || !conflict) return;
        void runModalAction(t('正在下载快照…'), () =>
          window.syncOverview.adoptForceSync(sharedId, {
            peerDeviceId: conflict.peerDeviceId,
            generation: conflict.generation,
            digest: conflict.digest,
            localRevision: info.binding?.localRevision,
            targets: info.binding?.targets,
          }),
        );
      };
      forceModal.showModal();
      (document.activeElement as HTMLElement | null)?.blur?.();
    } catch (error) {
      el('libError').textContent = String(error).split('Error: ').pop() || String(error);
    } finally {
      forceBusy = false;
      forceBtn.disabled = false;
    }
  };
}
