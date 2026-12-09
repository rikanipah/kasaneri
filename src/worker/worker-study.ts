/** Worker 复习会话与参数优化动作处理。 */
import { t } from '../core/i18n';
import type { StudyActions } from '../study/contracts';
import { optimizeParameters } from '../study/optimizer';
import type { StudyService } from '../study/study';
import type { Repository } from '../data/database';
import {
  invalidStudyRequest,
  studyRecord,
  validSessionMode,
  validStudyId,
  validStudyRevision,
  validateStudyChange,
  validateStudySubmission,
} from '../data/contracts';

export function handleReviewStart(study: StudyService, payload: any) {
  if (payload != null && (typeof payload !== 'object' || Array.isArray(payload))) invalidStudyRequest();
  const { folderId, mode } = payload ?? {};
  if ((folderId != null && !validStudyId(folderId)) || (mode !== undefined && mode !== 'cards' && mode !== 'reading'))
    invalidStudyRequest();
  return folderId == null ? study.start(null, mode) : study.startDeck(folderId, mode);
}

export function handleReviewStop(study: StudyService, payload: any) {
  if (payload !== undefined && !validSessionMode(payload?.mode)) invalidStudyRequest();
  return study.stop(payload?.mode);
}

export function handleReviewRefresh(study: StudyService, payload: any) {
  if (payload === undefined) return study.refresh();
  if (validSessionMode(payload?.mode) && payload.sessionId === undefined) return study.refresh(payload.mode);
  if (validStudyId(payload?.sessionId) && payload.mode === undefined) return study.refreshIfActive(payload.sessionId);
  invalidStudyRequest();
}

export function handleReviewFocus(study: StudyService, payload: any) {
  if (!validStudyId(payload?.id) || (payload.mode !== undefined && !validSessionMode(payload.mode)))
    invalidStudyRequest();
  return study.focus(payload.id, payload.mode);
}

export function handleUndoPauseCard(study: StudyService, payload: any) {
  if (!payload || (payload.sessionId !== undefined && !validStudyId(payload.sessionId))) invalidStudyRequest();
  return study.undoPause(payload.change === null ? null : validateStudyChange(payload.change), payload.sessionId);
}

export function handleReviewGrade(study: StudyService, payload: any) {
  const input = payload as StudyActions['reviewGrade']['input'];
  validateStudySubmission(input);
  if (input.rating === undefined) {
    if (input.action === undefined || !['read', 'later', 'soon', 'dismiss'].includes(input.action))
      invalidStudyRequest();
  } else if (input.action !== undefined || ![1, 2, 3, 4].includes(input.rating)) invalidStudyRequest();
  if (input.position !== undefined && !Number.isFinite(input.position)) invalidStudyRequest();
  if (
    input.againChildren !== undefined &&
    (!Array.isArray(input.againChildren) ||
      !input.againChildren.every(card => validStudyId(card?.id) && validStudyRevision(card?.revision)))
  )
    invalidStudyRequest();
  return study.grade(input);
}

export function handleReviewUndo(study: StudyService, payload: any) {
  if (payload == null) return study.undo();
  const { eventId, sessionId } = payload;
  if (
    (eventId !== undefined && !validStudyId(eventId)) ||
    (sessionId !== undefined && !validStudyId(sessionId)) ||
    (eventId === undefined && sessionId === undefined)
  )
    invalidStudyRequest();
  return study.undo(eventId, sessionId);
}

export async function handleOptimizeDeckApply(repository: Repository, study: StudyService, payload: any) {
  if (!studyRecord(payload) || !validStudyId(payload.folderId)) invalidStudyRequest();
  const folderId = payload.folderId;
  const { effective } = study.deckConfig(folderId);
  const trained = await optimizeParameters(repository, {
    folderId,
    includeDescendants: false,
    modelVersion: effective.fsrsVersion,
    nextDayStartsAt: study.config().settings.dayStartHour,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    enableShortTerm: effective.enableShortTerm,
    currentWeights: effective.fsrsWeights,
  });
  const latest = study.deckConfig(folderId);
  if (
    latest.effective.fsrsVersion !== effective.fsrsVersion ||
    latest.effective.enableShortTerm !== effective.enableShortTerm ||
    JSON.stringify(latest.effective.fsrsWeights) !== JSON.stringify(effective.fsrsWeights)
  ) {
    throw Error(t('训练期间牌组的 FSRS 设置已更新，请重新优化。'));
  }
  await study.saveDeckConfig({
    folderId,
    overrides: { ...latest.overrides, fsrsVersion: effective.fsrsVersion, fsrsWeights: trained.weights },
  });
  return trained;
}

import { zoneId, zoneKind, zonePage, zonePlacement } from '../data/contracts';

export async function handleZoneAction(repository: Repository, study: StudyService, action: string, payload: any) {
  const zone = zoneKind(payload?.zone);
  if (action === 'zoneChildren') {
    const { cursor, limit } = zonePage(payload.cursor, payload.limit);
    return repository.zones.children(zone, payload.parentId == null ? null : zoneId(payload.parentId), cursor, limit);
  }
  if (action === 'zoneCreateContainer') {
    const res = repository.zones.createContainer(
      zone,
      payload.title,
      payload.parentId == null ? null : zoneId(payload.parentId),
    );
    if (zone === 'review') await study.hierarchyChanged();
    return res;
  }
  if (action === 'zoneRenameContainer') {
    const res = repository.zones.renameContainer(zone, zoneId(payload.id), payload.title);
    if (zone === 'review') await study.hierarchyChanged();
    return res;
  }
  if (action === 'zoneMoveContainer') {
    const res = repository.zones.moveContainer(
      zone,
      zoneId(payload.id),
      payload.parentId == null ? null : zoneId(payload.parentId),
      ...zonePlacement(payload.peerId, payload.after),
    );
    if (zone === 'review') await study.hierarchyChanged();
    return res;
  }
  if (action === 'zoneRemoveContainer') {
    const res = repository.zones.removeContainer(zone, zoneId(payload.id), payload.onlyIfEmpty === true);
    if (zone === 'review') await study.hierarchyChanged();
    return res;
  }
  if (action === 'zoneRestoreContainer') {
    repository.zones.restoreContainer(zone, payload?.snapshot);
    if (zone === 'review') await study.hierarchyChanged();
    return undefined;
  }
  if (action === 'zoneMoveCards') {
    if (!Array.isArray(payload.cardIds)) throw Error(t('无效请求。'));
    const res = repository.zones.moveCards(
      zone,
      payload.cardIds.map(zoneId),
      zoneId(payload.containerId),
      ...zonePlacement(payload.peerId, payload.after),
    );
    if (zone === 'review') study.invalidateReviewQueue();
    return res;
  }
  throw Error(t('无效的数据操作。'));
}
