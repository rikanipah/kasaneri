/** Worker 复习会话、分区容器、参数配置与 FSRS 优化动作处理器。 */
import type { OptimizationBatchInput, OptimizationDraftInput } from '../../core/optimization-batch';
import { optimizationScope } from '../../study/optimization-batch';
import { buildWhere } from '../../catalog/where';
import { t } from '../../core/i18n';
import { withReadingPointSave, withReadingPointUndo } from '../../sync/content-sync';
import type { KindChangeUndoSnapshot } from '../../core/model';
import type { ReviewSettings } from '../../core/settings';
import { dayStartMs } from '../../core/study-day';
import {
  invalidStudyRequest,
  readKindChange,
  studyRecord,
  validateStudyChange,
  validateStudySubmission,
  type UnknownObject,
  validSessionMode,
  validStudyId,
  validStudyRevision,
  zoneId,
  zoneKind,
  zonePage,
  zonePlacement,
} from '../../data/contracts';
import { optimizeParameters, retentionReport } from '../../study/analytics';
import type { StudyActions } from '../../study/contracts';
import type { StudyService } from '../../study/study';
import type { WorkerAccess } from '../context';
import type { StudyHandlers } from './study-access';

function trainingComparisonProfile(
  study: Pick<StudyService, 'config' | 'deckConfig'>,
  folderId: unknown,
): ReviewSettings | null {
  try {
    if (folderId == null) return structuredClone(study.config().settings);
    if (validStudyId(folderId)) return structuredClone(study.deckConfig(folderId).effective);
  } catch {
    // 丢失的牌组等无法证明当前参数；不把比较缺件转成默认值。
  }
  return null;
}

function readKindChangeUndo(payload: unknown): KindChangeUndoSnapshot {
  if (!studyRecord(payload)) invalidStudyRequest();
  const { id, previousKind, afterKind, afterRevision } = payload;
  if (
    !validStudyId(id) ||
    (previousKind !== 'topic' && previousKind !== 'material' && previousKind !== 'cloze') ||
    (afterKind !== 'topic' && afterKind !== 'material' && afterKind !== 'cloze') ||
    !Number.isInteger(afterRevision)
  )
    invalidStudyRequest();
  return payload as KindChangeUndoSnapshot & UnknownObject;
}

function previewToken(payload: unknown): string {
  if (!studyRecord(payload) || Object.keys(payload).length !== 1 || !validStudyId(payload.token)) invalidStudyRequest();
  return payload.token;
}

type SaveGlobal = () => ReturnType<StudyService['saveConfig']>;
async function saveGlobal(ctx: WorkerAccess<{ study: 'config'; directory: 'invalidate' }>, save: SaveGlobal) {
  const before = ctx.study.config().settings.defaultFolderName;
  const result = await save();
  const after = ctx.study.config().settings.defaultFolderName;
  if (after && after !== before) {
    ctx.directory.invalidate();
  }
  return result;
}

function batchInput(payload: unknown, body: UnknownObject): OptimizationBatchInput;
function batchInput(payload: unknown, body: UnknownObject, draft: true): OptimizationDraftInput;
function batchInput(payload: unknown, body: UnknownObject, draft = false): OptimizationDraftInput {
  if (!studyRecord(payload)) invalidStudyRequest();
  const { action, token } = body;
  if (action === 'status' && Object.keys(body).length === 1) return { action };
  if (
    draft &&
    (action === 'preview' || action === 'confirm' || action === 'restart') &&
    Object.keys(body).length === 2 &&
    typeof token === 'string' &&
    token.length > 0 &&
    token.length <= 64
  )
    return { action, token };
  if (
    (action !== 'start' && action !== 'resume' && action !== 'step' && action !== 'discard') ||
    typeof token !== 'string' ||
    token.length > 64 ||
    Object.keys(body).length !== 2
  )
    invalidStudyRequest();
  return { action, token };
}

export const STUDY_HANDLERS: StudyHandlers = {
  zoneContainers: (ctx, _payload, body) => ctx.repository.zones.listContainers(zoneKind(body.zone)),
  zoneChildren: async (ctx, _payload, body) => {
    const zone = zoneKind(body.zone);
    const { cursor, limit } = zonePage(body.cursor, body.limit);
    return ctx.repository.zones.children(
      zone,
      body.parentId == null ? null : zoneId(body.parentId),
      cursor,
      limit,
      body.reviewTreeContinuation === true,
    );
  },
  zoneCreateContainer: async (ctx, _payload, body) => {
    const zone = zoneKind(body.zone);
    const res = ctx.repository.zones.createContainer(
      zone,
      body.title as string,
      body.parentId == null ? null : zoneId(body.parentId),
    );
    if (zone === 'review') await ctx.study.hierarchyChanged();
    return res;
  },
  zoneRenameContainer: async (ctx, _payload, body) => {
    const zone = zoneKind(body.zone);
    const res = ctx.repository.zones.renameContainer(zone, zoneId(body.id), body.title as string);
    if (zone === 'review') await ctx.study.hierarchyChanged();
    return res;
  },
  zoneMoveContainer: async (ctx, _payload, body) => {
    const zone = zoneKind(body.zone);
    const res = ctx.repository.zones.moveContainer(
      zone,
      zoneId(body.id),
      body.parentId == null ? null : zoneId(body.parentId),
      ...zonePlacement(body.peerId, body.after),
    );
    if (zone === 'review') await ctx.study.hierarchyChanged();
    return res;
  },
  zoneRemoveContainer: async (ctx, _payload, body) => {
    const zone = zoneKind(body.zone);
    const res = ctx.repository.zones.removeContainer(zone, zoneId(body.id), body.onlyIfEmpty === true);
    if (zone === 'review') await ctx.study.hierarchyChanged();
    return res;
  },
  zoneRestoreContainer: async (ctx, _payload, body) => {
    const zone = zoneKind(body.zone);
    ctx.repository.zones.restoreContainer(
      zone,
      body.snapshot as Parameters<typeof ctx.repository.zones.restoreContainer>[1],
    );
    if (zone === 'review') await ctx.study.hierarchyChanged();
    return undefined;
  },
  zoneMoveCards: async (ctx, _payload, body) => {
    const zone = zoneKind(body.zone);
    if (!Array.isArray(body.cardIds)) throw Error(t('无效请求。'));
    const res = ctx.repository.zones.moveCards(
      zone,
      body.cardIds.map(zoneId),
      zoneId(body.containerId),
      ...zonePlacement(body.peerId, body.after),
    );
    if (zone === 'review') ctx.study.invalidateReviewQueue();
    return res;
  },
  zoneBranches: (ctx, _payload, body) => ctx.repository.zones.branches(zoneKind(body.zone)),
  zonePath: (ctx, _payload, body) => ctx.repository.zones.path(zoneKind(body.zone), zoneId(body.id)),
  systemFolderCounts: ctx => ctx.repository.zones.systemFolderCounts(),

  configGet: ctx => ctx.study.config(),
  configSave: (ctx, _payload, body) => {
    if (!studyRecord(body.settings) || !studyRecord(body.shortcuts)) invalidStudyRequest();
    return saveGlobal(ctx, () => ctx.study.saveConfig({ settings: body.settings, shortcuts: body.shortcuts }, true));
  },
  configPreview: (ctx, payload, body) => {
    if (!studyRecord(payload) || !studyRecord(body.settings) || !studyRecord(body.shortcuts)) invalidStudyRequest();
    return ctx.study.previewConfig({ settings: body.settings, shortcuts: body.shortcuts });
  },
  configConfirm: (ctx, payload) => {
    const token = previewToken(payload);
    return saveGlobal(ctx, () => ctx.study.confirmConfig(token));
  },
  configPreviewCancel: (ctx, payload) => ctx.study.cancelConfigPreview(previewToken(payload)),
  deckConfigPreview: (ctx, payload, body) => {
    const { folderId, overrides } = body;
    if (!studyRecord(payload) || !validStudyId(folderId) || (overrides !== null && !studyRecord(overrides)))
      invalidStudyRequest();
    return ctx.study.previewDeckConfig({ folderId, overrides });
  },
  deckConfigConfirm: (ctx, payload) => ctx.study.confirmDeckConfig(previewToken(payload)),
  deckConfig: (ctx, _payload, body) => {
    if (!validStudyId(body.folderId)) invalidStudyRequest();
    return ctx.study.deckConfig(body.folderId);
  },
  deckConfigSave: async (ctx, _payload, body) => {
    const { folderId, overrides } = body;
    if (!validStudyId(folderId) || (overrides !== null && !studyRecord(overrides))) invalidStudyRequest();
    return ctx.study.saveDeckConfig({ folderId, overrides }, true);
  },
  nodeStudy: (ctx, _payload, body) => {
    if (!validStudyId(body.id)) invalidStudyRequest();
    return ctx.study.nodeState(body.id);
  },
  setPriority: (ctx, _payload, body) => {
    const { id, priority, reading, priorityEvent } = body;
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
    if (
      priorityEvent !== undefined &&
      (!studyRecord(priorityEvent) ||
        !validStudyId(priorityEvent.eventId) ||
        priorityEvent.eventId.length > 128 ||
        (priorityEvent.expected !== null && typeof priorityEvent.expected !== 'number') ||
        (priorityEvent.undo !== undefined && typeof priorityEvent.undo !== 'boolean') ||
        (priorityEvent.undo && readingInput))
    )
      invalidStudyRequest();
    return ctx.study.setPriority(
      id,
      priority,
      readingInput,
      priorityEvent as Parameters<StudyService['setPriority']>[3],
    );
  },
  setStudyEnabled: (ctx, _payload, body) => {
    const { id, enabled, memoryMode } = body;
    if (
      !validStudyId(id) ||
      typeof enabled !== 'boolean' ||
      (memoryMode !== undefined && memoryMode !== 'preserve' && memoryMode !== 'new')
    )
      invalidStudyRequest();
    if (enabled && memoryMode === undefined && ctx.study.previewEnrollment([id]).needChoice)
      throw Error(t('卡片状态已变化，请重新确认。'));
    return ctx.study.setEnabled(id, enabled, memoryMode);
  },
  previewStudyEnrollment: (ctx, _payload, body) => {
    const { ids } = body;
    if (!Array.isArray(ids) || !ids.every(validStudyId)) invalidStudyRequest();
    return ctx.study.previewEnrollment(ids);
  },
  buryCard: (ctx, payload) => {
    validateStudySubmission(payload);
    return ctx.study.buryActive(payload as Parameters<StudyService['buryActive']>[0]);
  },
  undoBuryCard: (ctx, _payload, body) => {
    if (!validStudyId(body.sessionId)) invalidStudyRequest();
    return ctx.study.undoBury(validateStudyChange(body.change), body.sessionId);
  },
  setRetentionBatch: (ctx, _payload, body) => {
    const { ids, hold } = body;
    if (!Array.isArray(ids) || !ids.length || !ids.every(validStudyId) || typeof hold !== 'boolean')
      invalidStudyRequest();
    if (body.undoGroup !== undefined && !validStudyId(body.undoGroup)) invalidStudyRequest();
    const result = ctx.study.setHoldBatch(ids, hold, body.undoGroup as string | undefined);
    ctx.directory.invalidate();
    return result;
  },
  setCardHold: (ctx, _payload, body) => {
    const { id, hold } = body;
    if (!validStudyId(id) || typeof hold !== 'boolean') invalidStudyRequest();
    if (body.undoGroup !== undefined && !validStudyId(body.undoGroup)) invalidStudyRequest();
    const res = ctx.study.setHold(id, hold, body.undoGroup as string | undefined);
    ctx.directory.invalidate();
    return res;
  },
  setStudyEnabledBatch: (ctx, _payload, body) => {
    const { ids, enabled, decisions } = body;
    if (!Array.isArray(ids) || !ids.every(validStudyId) || typeof enabled !== 'boolean') invalidStudyRequest();
    if (decisions !== undefined) {
      if (!decisions || typeof decisions !== 'object' || Array.isArray(decisions)) invalidStudyRequest();
      for (const [id, mode] of Object.entries(decisions as Record<string, string>))
        if (!validStudyId(id) || (mode !== 'preserve' && mode !== 'new')) invalidStudyRequest();
    }
    return ctx.study.setEnabledBatch(ids, enabled, decisions as Record<string, 'preserve' | 'new'> | undefined);
  },
  restoreStudyEnabledBatch: (ctx, _payload, body) => {
    const { changes, preserveBurial } = body;
    if (!Array.isArray(changes) || (preserveBurial !== undefined && typeof preserveBurial !== 'boolean'))
      invalidStudyRequest();
    return ctx.study.restoreEnabledBatch(changes.map(validateStudyChange), preserveBurial);
  },
  changeKind: (ctx, payload) => {
    const input = readKindChange(payload);
    const result = withReadingPointSave(ctx.repository, input.id, () => ctx.study.changeKind(input.id, input.kind));
    ctx.directory.invalidate();
    return result;
  },
  undoChangeKind: (ctx, payload) => {
    const input = readKindChangeUndo(payload);
    const result = withReadingPointUndo(ctx.repository, input.id, () => ctx.study.undoChangeKind(input));
    ctx.directory.invalidate();
    return result;
  },
  cardInfo: (ctx, _payload, body) => ctx.study.cardInfo(body as Parameters<StudyService['cardInfo']>[0]),
  statistics: (ctx, _payload, body) => {
    const query = typeof body.query === 'string' ? body.query.trim() : '';
    const filter = query
      ? buildWhere(
          {
            blockedJson: ctx.repository.catalog.blockedJson,
            now: () => Date.now(),
            dayStartNow: () => dayStartMs(Date.now(), ctx.study.config().settings.dayStartHour),
          },
          { query, kinds: [], statuses: [], conflictIds: [] },
        )
      : undefined;
    return ctx.study.statistics({ ...body, query, filter } as Parameters<StudyService['statistics']>[0]);
  },
  optimizeDeck: async (ctx, _payload, body) => {
    const compareRequested = body.compareTrainingSamples === true;
    const profile = trainingComparisonProfile(ctx.study, body.folderId);
    const result = await optimizeParameters(ctx.repository, {
      ...body,
      comparisonProfile: profile,
      ignoreRevlogsBefore: profile?.ignoreRevlogsBefore,
      nextDayStartsAt: ctx.study.config().settings.dayStartHour,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    } as Parameters<typeof optimizeParameters>[1]);
    if (!compareRequested) delete result.comparison;
    return result;
  },
  optimizeBatch: (ctx, payload, body) => ctx.ops.runOptimizationBatch(batchInput(payload, body), false),
  optimizeBatchDraft: (ctx, payload, body) => ctx.ops.runOptimizationBatch(batchInput(payload, body, true), true),
  optimizeDeckApply: async (ctx, payload, body) => {
    if (!studyRecord(payload) || (body.folderId !== null && !validStudyId(body.folderId))) invalidStudyRequest();
    if (ctx.study.config().settings.rescheduleOnChange) throw Error(t('训练期间牌组的 FSRS 设置已更新，请重新优化。'));
    const folderId = body.folderId === null ? null : (body.folderId as string);
    const profile = trainingComparisonProfile(ctx.study, folderId);
    if (!profile) throw Error(t('牌组不存在或已删除。'));
    const hour = ctx.study.config().settings.dayStartHour;
    const trained = await optimizeParameters(ctx.repository, {
      folderId,
      modelVersion: profile.fsrsVersion,
      ignoreRevlogsBefore: profile.ignoreRevlogsBefore,
      nextDayStartsAt: hour,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      enableShortTerm: profile.enableShortTerm,
      currentWeights: profile.fsrsWeights,
      comparisonProfile: profile,
    });
    // 批量自动采用只放行 adoptable；健康未过、无改善、比较失败和报错一律零写入跳过。
    if (ctx.study.config().settings.rescheduleOnChange) throw Error(t('训练期间牌组的 FSRS 设置已更新，请重新优化。'));
    if (trained.assessment?.eligibility !== 'adoptable') return { ...trained, applied: false };
    if (folderId === null) {
      const current = ctx.study.config();
      if (
        current.settings.dayStartHour !== hour ||
        current.settings.ignoreRevlogsBefore !== profile.ignoreRevlogsBefore ||
        current.settings.fsrsVersion !== profile.fsrsVersion ||
        current.settings.enableShortTerm !== profile.enableShortTerm ||
        JSON.stringify(current.settings.fsrsWeights) !== JSON.stringify(profile.fsrsWeights)
      ) {
        throw Error(t('训练期间牌组的 FSRS 设置已更新，请重新优化。'));
      }
      await ctx.study.saveConfig({
        settings: { ...current.settings, fsrsWeights: trained.weights },
        shortcuts: current.shortcuts,
      });
      return { ...trained, applied: true };
    }
    const latest = ctx.study.deckConfig(folderId);
    if (
      ctx.study.config().settings.dayStartHour !== hour ||
      latest.effective.ignoreRevlogsBefore !== profile.ignoreRevlogsBefore ||
      latest.effective.fsrsVersion !== profile.fsrsVersion ||
      latest.effective.enableShortTerm !== profile.enableShortTerm ||
      JSON.stringify(latest.effective.fsrsWeights) !== JSON.stringify(profile.fsrsWeights)
    ) {
      throw Error(t('训练期间牌组的 FSRS 设置已更新，请重新优化。'));
    }
    await ctx.study.saveDeckConfig({
      folderId,
      overrides: { ...latest.overrides, fsrsVersion: profile.fsrsVersion, fsrsWeights: trained.weights },
    });
    return { ...trained, applied: true };
  },
  optimizeDeckList: ctx => optimizationScope(ctx.study),
  retentionReport: (ctx, _payload, body) =>
    retentionReport(ctx.repository, body as Parameters<typeof retentionReport>[1]),
  simulateWorkload: (ctx, _payload, body) =>
    ctx.study.simulateWorkload(typeof body.folderId === 'string' ? body.folderId : null),
  minimumRetention: (ctx, payload, body) => {
    if (payload !== undefined && (!studyRecord(payload) || Object.keys(payload).some(key => key !== 'folderId')))
      invalidStudyRequest();
    const id = body.folderId ?? null;
    if (id !== null && !validStudyId(id)) invalidStudyRequest();
    return ctx.study.minimumRetention(id);
  },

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
  gradeTreeReading: (ctx, payload) => {
    if (!studyRecord(payload) || Object.keys(payload).some(key => !['id', 'action', 'position'].includes(key)))
      invalidStudyRequest();
    const { id, action, position } = payload;
    if (!validStudyId(id) || (action !== 'read' && action !== 'later' && action !== 'dismiss')) invalidStudyRequest();
    if (position !== undefined && (typeof position !== 'number' || !Number.isFinite(position) || position < 0))
      invalidStudyRequest();
    if (action === 'later') ctx.directory.invalidate();
    return ctx.study.gradeTreeReading({ id, action, position });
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
    if (input.action === 'later') ctx.directory.invalidate();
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
  resetTodoMemory: (ctx, _payload, body) => {
    if (body.ids !== undefined) {
      if (body.id !== undefined || !Array.isArray(body.ids) || !body.ids.length || !body.ids.every(validStudyId))
        invalidStudyRequest();
      return ctx.study.resetTodoBatch(body.ids);
    }
    if (!validStudyId(body.id)) invalidStudyRequest();
    return ctx.study.resetTodo(body.id);
  },
  clearMemoryHistory: (ctx, _payload, body) => {
    if (!validStudyId(body.id)) invalidStudyRequest();
    return ctx.study.clearMemoryHistory(body.id);
  },
  reviewUndo: (ctx, payload, body) => {
    ctx.directory.invalidate();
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
