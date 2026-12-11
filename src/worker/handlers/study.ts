/** Worker 复习会话、分区容器、参数配置与 FSRS 优化动作处理器。 */
import { buildWhere } from '../../catalog/where';
import { t } from '../../core/i18n';
import { dayStartMs } from '../../core/study-day';
import {
  invalidStudyRequest,
  readKindChange,
  studyRecord,
  validateStudyChange,
  validateStudySubmission,
  validSessionMode,
  validStudyId,
  validStudyRevision,
  zoneId,
  zoneKind,
  zonePage,
  zonePlacement,
} from '../../data/contracts';
import type { StudyActions } from '../../study/contracts';
import type { StudyService } from '../../study/study';
import type { WorkerActionHandler, WorkerRuntimeContext } from '../context';

async function handleZoneAction(
  ctx: WorkerRuntimeContext,
  action: string,
  payload: unknown,
  body: { [key: string]: unknown },
) {
  const zone = zoneKind(body.zone);
  if (action === 'zoneChildren') {
    const { cursor, limit } = zonePage(body.cursor, body.limit);
    return ctx.repository.zones.children(zone, body.parentId == null ? null : zoneId(body.parentId), cursor, limit);
  }
  if (action === 'zoneCreateContainer') {
    const res = ctx.repository.zones.createContainer(
      zone,
      body.title as string,
      body.parentId == null ? null : zoneId(body.parentId),
    );
    if (zone === 'review') await ctx.study.hierarchyChanged();
    return res;
  }
  if (action === 'zoneRenameContainer') {
    const res = ctx.repository.zones.renameContainer(zone, zoneId(body.id), body.title as string);
    if (zone === 'review') await ctx.study.hierarchyChanged();
    return res;
  }
  if (action === 'zoneMoveContainer') {
    const res = ctx.repository.zones.moveContainer(
      zone,
      zoneId(body.id),
      body.parentId == null ? null : zoneId(body.parentId),
      ...zonePlacement(body.peerId, body.after),
    );
    if (zone === 'review') await ctx.study.hierarchyChanged();
    return res;
  }
  if (action === 'zoneRemoveContainer') {
    const res = ctx.repository.zones.removeContainer(zone, zoneId(body.id), body.onlyIfEmpty === true);
    if (zone === 'review') await ctx.study.hierarchyChanged();
    return res;
  }
  if (action === 'zoneRestoreContainer') {
    ctx.repository.zones.restoreContainer(
      zone,
      body.snapshot as Parameters<typeof ctx.repository.zones.restoreContainer>[1],
    );
    if (zone === 'review') await ctx.study.hierarchyChanged();
    return undefined;
  }
  if (action === 'zoneMoveCards') {
    if (!Array.isArray(body.cardIds)) throw Error(t('无效请求。'));
    const res = ctx.repository.zones.moveCards(
      zone,
      body.cardIds.map(zoneId),
      zoneId(body.containerId),
      ...zonePlacement(body.peerId, body.after),
    );
    if (zone === 'review') ctx.study.invalidateReviewQueue();
    return res;
  }
  throw Error(t('无效的数据操作。'));
}

export const STUDY_HANDLERS: { [key: string]: WorkerActionHandler } = {
  zoneContainers: (ctx, _payload, body) => ctx.repository.zones.listContainers(zoneKind(body.zone)),
  zoneChildren: (ctx, payload, body) => handleZoneAction(ctx, 'zoneChildren', payload, body),
  zoneCreateContainer: (ctx, payload, body) => handleZoneAction(ctx, 'zoneCreateContainer', payload, body),
  zoneRenameContainer: (ctx, payload, body) => handleZoneAction(ctx, 'zoneRenameContainer', payload, body),
  zoneMoveContainer: (ctx, payload, body) => handleZoneAction(ctx, 'zoneMoveContainer', payload, body),
  zoneRemoveContainer: (ctx, payload, body) => handleZoneAction(ctx, 'zoneRemoveContainer', payload, body),
  zoneRestoreContainer: (ctx, payload, body) => handleZoneAction(ctx, 'zoneRestoreContainer', payload, body),
  zoneMoveCards: (ctx, payload, body) => handleZoneAction(ctx, 'zoneMoveCards', payload, body),
  zoneBranches: (ctx, _payload, body) => ctx.repository.zones.branches(zoneKind(body.zone)),
  zonePath: (ctx, _payload, body) => ctx.repository.zones.path(zoneKind(body.zone), zoneId(body.id)),
  systemFolderCounts: ctx => ctx.repository.zones.systemFolderCounts(),

  configGet: ctx => ctx.study.config(),
  configSave: async (ctx, _payload, body) => {
    if (!studyRecord(body.settings) || !studyRecord(body.shortcuts)) invalidStudyRequest();
    const before = ctx.study.config().settings.defaultFolderName;
    const result = await ctx.study.saveConfig({ settings: body.settings, shortcuts: body.shortcuts });
    const after = ctx.study.config().settings.defaultFolderName;
    if (after && after !== before) {
      ctx.repository.renameDefaultFolder(after);
      ctx.directory.invalidate();
      await ctx.study.hierarchyChanged();
    }
    return result;
  },
  deckConfig: (ctx, _payload, body) => {
    if (!validStudyId(body.folderId)) invalidStudyRequest();
    return ctx.study.deckConfig(body.folderId);
  },
  deckConfigSave: async (ctx, _payload, body) => {
    const { folderId, overrides } = body;
    if (!validStudyId(folderId) || (overrides !== null && !studyRecord(overrides))) invalidStudyRequest();
    return ctx.study.saveDeckConfig({ folderId, overrides });
  },
  nodeStudy: (ctx, _payload, body) => {
    if (!validStudyId(body.id)) invalidStudyRequest();
    return ctx.study.nodeState(body.id);
  },
  setPriority: (ctx, _payload, body) => {
    const { id, priority, reading } = body;
    if (!validStudyId(id) || (priority !== null && typeof priority !== 'number')) invalidStudyRequest();
    let readingInput: Parameters<StudyService['setPriority']>[2];
    if (reading !== undefined) {
      if (
        !studyRecord(reading) ||
        typeof reading.position !== 'number' ||
        !Number.isFinite(reading.position) ||
        reading.position < 0
      )
        invalidStudyRequest();
      validateStudySubmission(reading);
      readingInput = reading as Parameters<StudyService['setPriority']>[2];
    }
    return ctx.study.setPriority(id, priority, readingInput);
  },
  setStudyEnabled: (ctx, _payload, body) => {
    const { id, enabled, memoryMode } = body;
    if (
      !validStudyId(id) ||
      typeof enabled !== 'boolean' ||
      (memoryMode !== undefined && memoryMode !== 'preserve' && memoryMode !== 'new')
    )
      invalidStudyRequest();
    return ctx.study.setEnabled(id, enabled, memoryMode);
  },
  buryCard: (ctx, payload) => {
    validateStudySubmission(payload);
    return ctx.study.buryActive(payload as Parameters<StudyService['buryActive']>[0]);
  },
  undoBuryCard: (ctx, _payload, body) => {
    if (!validStudyId(body.sessionId)) invalidStudyRequest();
    return ctx.study.undoBury(validateStudyChange(body.change), body.sessionId);
  },
  setCardHold: (ctx, _payload, body) => {
    const { id, hold } = body;
    if (!validStudyId(id) || typeof hold !== 'boolean') invalidStudyRequest();
    return ctx.study.setHold(id, hold);
  },
  setStudyEnabledBatch: (ctx, _payload, body) => {
    const { ids, enabled } = body;
    if (!Array.isArray(ids) || !ids.every(validStudyId) || typeof enabled !== 'boolean') invalidStudyRequest();
    return ctx.study.setEnabledBatch(ids, enabled);
  },
  restoreStudyEnabledBatch: (ctx, _payload, body) => {
    const { changes, preserveBurial } = body;
    if (!Array.isArray(changes) || (preserveBurial !== undefined && typeof preserveBurial !== 'boolean'))
      invalidStudyRequest();
    return ctx.study.restoreEnabledBatch(changes.map(validateStudyChange), preserveBurial);
  },
  changeKind: (ctx, payload) => {
    const input = readKindChange(payload);
    const result = ctx.study.changeKind(input.id, input.kind);
    ctx.directory.invalidate();
    return result;
  },
  cardInfo: (ctx, _payload, body) => ctx.study.cardInfo(body as Parameters<StudyService['cardInfo']>[0]),
  statistics: (ctx, _payload, body) => {
    const query = typeof body.query === 'string' ? body.query.trim() : '';
    const filter = query
      ? buildWhere(
          {
            now: () => Date.now(),
            dayStartNow: () => dayStartMs(Date.now(), ctx.study.config().settings.dayStartHour),
          },
          { query, kinds: [], statuses: [], conflictIds: [] },
        )
      : undefined;
    return ctx.study.statistics({ ...body, query, filter } as Parameters<StudyService['statistics']>[0]);
  },
  optimizeDeck: (ctx, _payload, body) =>
    ctx.ops.analytics.optimizeParameters({
      ...body,
      nextDayStartsAt: ctx.study.config().settings.dayStartHour,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    } as Parameters<typeof ctx.ops.analytics.optimizeParameters>[0]),
  optimizeDeckApply: async (ctx, payload, body) => {
    if (!studyRecord(payload) || !validStudyId(body.folderId)) invalidStudyRequest();
    const folderId = body.folderId;
    const { effective } = ctx.study.deckConfig(folderId);
    const trained = await ctx.ops.analytics.optimizeParameters({
      folderId,
      includeDescendants: false,
      modelVersion: effective.fsrsVersion,
      nextDayStartsAt: ctx.study.config().settings.dayStartHour,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      enableShortTerm: effective.enableShortTerm,
      currentWeights: effective.fsrsWeights,
    });
    const latest = ctx.study.deckConfig(folderId);
    if (
      latest.effective.fsrsVersion !== effective.fsrsVersion ||
      latest.effective.enableShortTerm !== effective.enableShortTerm ||
      JSON.stringify(latest.effective.fsrsWeights) !== JSON.stringify(effective.fsrsWeights)
    ) {
      throw Error(t('训练期间牌组的 FSRS 设置已更新，请重新优化。'));
    }
    await ctx.study.saveDeckConfig({
      folderId,
      overrides: { ...latest.overrides, fsrsVersion: effective.fsrsVersion, fsrsWeights: trained.weights },
    });
    return trained;
  },
  optimizeDeckList: ctx => ctx.ops.analytics.listOptimizationDecks(),
  retentionReport: (ctx, _payload, body) =>
    ctx.ops.analytics.cardRetentionReport(body as Parameters<typeof ctx.ops.analytics.cardRetentionReport>[0]),
  simulateWorkload: (ctx, _payload, body) =>
    ctx.study.simulateWorkload(typeof body.folderId === 'string' ? body.folderId : null),

  reviewStart: (ctx, payload, body) => {
    if (payload != null && (typeof payload !== 'object' || Array.isArray(payload))) invalidStudyRequest();
    const { folderId, mode } = body;
    if ((folderId != null && !validStudyId(folderId)) || (mode !== undefined && mode !== 'cards' && mode !== 'reading'))
      invalidStudyRequest();
    return folderId == null ? ctx.study.start(null, mode) : ctx.study.startDeck(folderId, mode);
  },
  reviewStop: (ctx, payload, body) => {
    if (payload !== undefined && !validSessionMode(body.mode)) invalidStudyRequest();
    return ctx.study.stop(body.mode as 'cards' | 'reading' | undefined);
  },
  reviewRefresh: (ctx, payload, body) => {
    if (payload === undefined) return ctx.study.refresh();
    if (validSessionMode(body.mode) && body.sessionId === undefined) return ctx.study.refresh(body.mode);
    if (validStudyId(body.sessionId) && body.mode === undefined) return ctx.study.refreshIfActive(body.sessionId);
    invalidStudyRequest();
  },
  reviewFocus: (ctx, _payload, body) => {
    if (!validStudyId(body.id) || (body.mode !== undefined && !validSessionMode(body.mode))) invalidStudyRequest();
    return ctx.study.focus(body.id, body.mode);
  },
  pauseCard: (ctx, payload) => {
    validateStudySubmission(payload);
    return ctx.study.pauseActive(payload as Parameters<StudyService['pauseActive']>[0]);
  },
  undoPauseCard: (ctx, payload, body) => {
    if (!payload || (body.sessionId !== undefined && !validStudyId(body.sessionId))) invalidStudyRequest();
    return ctx.study.undoPause(body.change === null ? null : validateStudyChange(body.change), body.sessionId);
  },
  reviewGrade: (ctx, payload) => {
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
    return ctx.study.grade(input);
  },
  reviewAgainDependents: (ctx, payload) => {
    validateStudySubmission(payload);
    return ctx.study.againDependents(payload as Parameters<StudyService['againDependents']>[0]);
  },
  recordForgotten: (ctx, _payload, body) => {
    if (!validStudyId(body.id)) invalidStudyRequest();
    return ctx.study.recordForgotten(body.id);
  },
  resetMemory: (ctx, _payload, body) => {
    if (!validStudyId(body.id)) invalidStudyRequest();
    return ctx.study.resetMemory(body.id);
  },
  clearMemoryHistory: (ctx, _payload, body) => {
    if (!validStudyId(body.id)) invalidStudyRequest();
    return ctx.study.clearMemoryHistory(body.id);
  },
  reviewUndo: (ctx, payload, body) => {
    if (payload == null) return ctx.study.undo();
    const { eventId, sessionId } = body;
    if (
      (eventId !== undefined && !validStudyId(eventId)) ||
      (sessionId !== undefined && !validStudyId(sessionId)) ||
      (eventId === undefined && sessionId === undefined)
    )
      invalidStudyRequest();
    return ctx.study.undo(eventId, sessionId);
  },
};
