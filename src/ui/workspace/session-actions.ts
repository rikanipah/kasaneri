/** 学习会话的加入复习、搁置、留存判断与待办暂停异步动作。 */
import { t } from '../../core/i18n';
import type { StudyRequest, StudySnapshot } from '../../core/model';
import { canGradeTreeReading, resolveEnrollmentMemory } from '../primitives';
import type { SessionDeps } from './session-deps';

export interface SessionActionHost {
  study: StudySnapshot | null;
  busy: boolean;
  readonly editing: boolean;
  readonly deps: SessionDeps;
  readonly studyRequest: StudyRequest;
  renderControls(): void;
  present(): Promise<void>;
  applyPresentation(): void;
}

export function gradeTreeCard(host: SessionActionHost, id: string, action: 'read' | 'later' | 'dismiss'): void {
  const { services, state, views, ui, readingAndMode } = host.deps;
  if (host.busy || host.study?.item?.id === id || !state.opensReviewZone || state.systemZone) return;
  host.busy = true;
  void services.enqueue(async () => {
    try {
      await services.save();
      const flags = await host.studyRequest('nodeStudy', { id });
      if (host.study?.item?.id === id || !canGradeTreeReading(flags)) return;
      const position = views.current()?.note.id === id ? readingAndMode.currentReadingPosition() : undefined;
      const eventId = await host.studyRequest('gradeTreeReading', { id, action, position });
      let held = false;
      const refresh = async () => {
        const latest = await host.studyRequest('nodeStudy', { id });
        if (latest) state.patchCardFlags(id, latest);
        if (views.current()?.note.id === id) ui.applyCardBadge();
        if (action === 'later') {
          await services.refreshLater(held !== Boolean(latest?.hold));
          held = Boolean(latest?.hold);
        }
        await services.refreshCounts();
      };
      services.recordUndo({
        run: async applied => {
          await services.save();
          await host.studyRequest('reviewUndo', { eventId });
          applied();
          await refresh();
        },
      });
      await refresh();
      services.message(
        held
          ? t('已加入留存判断：先放进暂存点，之后可在浏览卡片里取消或删除。')
          : action === 'read'
            ? t('读完')
            : action === 'later'
              ? t('稍后')
              : t('完成'),
      );
    } finally {
      host.busy = false;
      host.renderControls();
    }
  });
}

export function enrollSessionCard(host: SessionActionHost, id: string): void {
  const snapshot = host.study,
    item = snapshot?.item;
  if (
    host.busy ||
    !snapshot ||
    item?.kind !== 'reading' ||
    !item.isTest ||
    item.dismissed ||
    item.id !== id ||
    host.deps.views.current()?.note.id !== id
  )
    return;
  const input = {
    id,
    sessionId: snapshot.sessionId,
    token: item.token,
    revision: item.revision,
  } as const;
  host.busy = true;
  host.renderControls();
  void host.deps.services.enqueue(async () => {
    try {
      await host.deps.services.save();
      const plan = await resolveEnrollmentMemory(host.studyRequest, [id]);
      if (plan.cancel) return;
      const memoryMode = plan.decisions[id] ?? 'preserve';
      const { change, study } = await host.studyRequest('enrollReadingCard', { ...input, memoryMode });
      host.study = study;
      if (change)
        host.deps.services.recordUndo({
          cardId: id,
          run: async applied => {
            await host.deps.services.save();
            host.study = await host.studyRequest('undoReadingEnrollment', {
              change,
              sessionId: host.study?.sessionId,
            });
            applied();
            if (host.study) await host.present();
            else {
              host.applyPresentation();
              await host.deps.services.refreshCounts();
            }
          },
        });
      await host.present();
    } finally {
      host.busy = false;
      host.renderControls();
    }
  });
}

export function burySessionCard(host: SessionActionHost): void {
  const draft = host.deps.views.current();
  if (host.busy || host.editing || !host.study?.item || host.study.item.id !== draft?.note.id) return;
  const { sessionId, item } = host.study;
  host.busy = true;
  host.renderControls();
  void host.deps.services.enqueue(async () => {
    try {
      await host.deps.services.save();
      const { change, study: next } = await host.studyRequest('buryCard', {
        sessionId,
        token: item.token,
        revision: item.revision,
      });
      host.study = next;
      host.deps.services.recordUndo({
        cardId: item.id,
        run: async applied => {
          await host.deps.services.save();
          host.study = await host.studyRequest('undoBuryCard', { change, sessionId });
          applied();
          host.deps.state.clearCardFlags(item.id);
          if (host.study) await host.present();
          else {
            await host.deps.services.open(item.id, undefined, true);
            await host.deps.services.refreshCounts();
          }
        },
      });
      host.deps.state.patchCardFlags(item.id, { buried: true });
      await host.present();
      host.deps.ui.flashCardNotice(t('已搁置到下一个日切点'));
    } finally {
      host.busy = false;
      host.renderControls();
    }
  });
}

export function toggleSessionCardHold(host: SessionActionHost): void {
  void host.deps.services.enqueue(async () => {
    host.deps.ui.hideStudyMenu();
    const id = host.study?.item?.id || host.deps.views.current()?.note.id;
    if (!id) return;
    await host.deps.services.save();
    const state = await host.studyRequest('nodeStudy', { id });
    const hold = !state?.hold;
    const undoGroup = await host.studyRequest('setCardHold', { id, hold });
    const flagsAfter = await host.studyRequest('nodeStudy', { id });
    if (flagsAfter) host.deps.state.patchCardFlags(id, flagsAfter);
    else host.deps.state.patchCardFlags(id, { hold, reviewEnabled: false, enabled: false });
    await host.deps.services.refreshLater?.(true);
    if (hold && host.study?.item?.id === id) {
      host.study = await host.studyRequest('reviewRefresh');
      await host.present();
    }
    host.deps.ui.applyCardBadge();
    await host.deps.services.refreshCounts();
    host.deps.services.message(
      hold ? t('已加入留存判断：先放进暂存点，之后可在浏览卡片里取消或删除。') : t('已取消留存判断。'),
    );
    host.deps.services.recordUndo({
      run: async applied => {
        await host.studyRequest('setCardHold', { id, hold: !hold, undoGroup });
        applied();
        const flags = await host.studyRequest('nodeStudy', { id });
        if (flags) host.deps.state.patchCardFlags(id, flags);
        await host.deps.services.refreshLater?.(true);
        if (host.study) {
          host.study = await host.studyRequest('reviewRefresh');
          await host.present();
        }
        host.deps.ui.applyCardBadge();
        await host.deps.services.refreshCounts();
        host.deps.services.message(!hold ? t('已撤销：卡片回到留存判断。') : t('已取消留存判断。'));
      },
    });
  });
}

export function pauseSessionReview(host: SessionActionHost): void {
  void host.deps.services.enqueue(async () => {
    host.deps.ui.hideStudyMenu();
    if (!host.study?.item || host.study.item.kind !== 'fsrs') return;
    await host.deps.services.save();
    const { sessionId, item } = host.study;

    const { change, study: next } = await host.studyRequest('pauseCard', {
      sessionId,
      token: item.token,
      revision: item.revision,
    });
    host.study = next;
    const refreshFlags = async () => {
      const flags = await host.studyRequest('nodeStudy', { id: item.id });
      if (flags) host.deps.state.patchCardFlags(item.id, flags);
      return flags;
    };
    host.deps.services.recordUndo({
      cardId: item.id,
      run: async applied => {
        const restored = await host.studyRequest('undoPauseCard', { change, sessionId });
        applied();
        host.study = restored;
        const flags = await refreshFlags();
        if (host.study) {
          await host.present();
          host.deps.views.tree().reveal(item.id);
        } else {
          await host.deps.services.open(item.id, undefined, true);
        }
        host.deps.ui.applyCardBadge();
        host.deps.services.message(
          !restored?.pauseUndoStale && flags?.reviewEnabled
            ? t('已撤销：卡片恢复暂停前的排程。')
            : flags?.pushEnabled && !flags.reviewEnabled && !flags.hold
              ? t('卡片期间已有新的排程变化，未覆盖新状态；已按当前状态保持待办暂停。')
              : t('卡片的排程已变化，无法撤销。'),
        );
      },
    });
    await refreshFlags();

    await host.present();
    host.deps.ui.applyCardBadge();
    host.deps.ui.flashCardNotice(t('上张卡片已进入待办暂停'));
  });
}
