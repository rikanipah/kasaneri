/** 复习/待办评分提交事务与撤销事务逻辑。 */
import { randomUUID } from 'node:crypto';
import { Rating } from 'ts-fsrs';
import { t } from '../core/i18n';
import type { AgainChildSelection, Material, StudySnapshot } from '../core/model';
import type { Repository } from '../data/database';
import { applyReadingAction, type ReadingAction } from '../reading/actions';
import type { PushContext } from '../reading/push';
import { readSchedule, recordTagChange } from '../sync/study-changes';
import { againChildBatch, childOperations, findUndoableOperation, restoreOperation } from './undo';
import type { SessionState } from './study-session-view';

type Row = Record<string, unknown>;

export interface GradeSubmitDeps {
  repository: Repository;
  now: () => number;
  hasQuota: (node: Material, session: SessionState, before: Row) => boolean;
  checkedAgainChildren: (nodeId: string, selection: AgainChildSelection[]) => Array<{ node: Material; before: Row }>;
  operationState: (id: string, row: Row) => Row;
  applyFsrsGrade: (
    node: Material,
    before: Row,
    rating: 1 | 2 | 3 | 4,
    now: number,
    eventId: string,
    details: Record<string, unknown>,
  ) => void;
  logOperation: (
    id: string,
    eventId: string,
    sessionId: string,
    kind: 'fsrs' | 'reading',
    now: number,
    before: Row,
    after: Row,
  ) => void;
  stateRow: (node: Material, mode: 'cards' | 'reading') => Row | undefined;
  buryRelated: (node: Material, now: number) => any[];
  pushContext: () => PushContext;
  invalidate: () => void;
  setLastGraded: (entry: { id: string; at: number }) => void;
  next: (session: SessionState) => void;
  snapshotSession: (session: SessionState) => StudySnapshot;
}

export function runGradeSubmission(
  deps: GradeSubmitDeps,
  session: SessionState & { submitted: Set<string> },
  node: Material,
  before: Row,
  input: {
    token: string;
    rating?: 1 | 2 | 3 | 4;
    action?: 'read' | 'later' | 'soon' | 'dismiss';
    position?: number;
    againChildren?: AgainChildSelection[];
  },
): StudySnapshot {
  if (!deps.hasQuota(node, session, before)) throw Error(t('已达到此牌组的每日上限，请刷新队列。'));
  const now = deps.now(),
    kind = session.mode === 'cards' ? 'fsrs' : 'reading',
    eventId = input.token;
  if (
    input.againChildren !== undefined &&
    (kind !== 'fsrs' || input.rating !== Rating.Again || !Array.isArray(input.againChildren))
  )
    throw Error(t('请在父卡的重来操作中选择子卡。'));
  try {
    deps.repository.transaction(() => {
      const children = deps.checkedAgainChildren(node.id, input.againChildren ?? []);
      if (Number.isFinite(Number(input.position)))
        deps.repository
          .query('UPDATE reading_state SET reading_position=? WHERE node_id=?')
          .run(Math.min(1e8, Math.max(0, Math.floor(Number(input.position)))), node.id);
      const beforeOperation = deps.operationState(node.id, before);
      if (kind === 'fsrs') {
        if (![1, 2, 3, 4].includes(Number(input.rating))) throw Error(t('评价无效。'));
        deps.applyFsrsGrade(node, before, input.rating!, now, eventId, {
          durationMs: Math.max(0, Math.min(600000, now - session.shownAt)),
        });
        for (const child of children) {
          const childEvent = randomUUID(),
            previous = deps.operationState(child.node.id, child.before);
          deps.applyFsrsGrade(child.node, child.before, Rating.Again, now, childEvent, {
            source: 'selected_child_again',
            parentEventId: eventId,
          });
          deps.logOperation(
            child.node.id,
            childEvent,
            againChildBatch + eventId,
            'fsrs',
            now,
            previous,
            deps.stateRow(child.node, 'cards')!,
          );
        }
        const tagsBefore = readSchedule(deps.repository, node.id)!;
        deps.repository.query("DELETE FROM node_tags WHERE node_id=? AND tag='buried'").run(node.id);
        deps.repository.query('UPDATE review_cards SET buried_until=0 WHERE node_id=?').run(node.id);
        deps.repository.query('UPDATE reading_state SET buried_until=0 WHERE node_id=?').run(node.id);
        recordTagChange(deps.repository, node.id, now, tagsBefore, readSchedule(deps.repository, node.id)!);
        const buried = deps.buryRelated(node, now);
        if (buried.length) (beforeOperation as any)._buried = buried;
      } else {
        applyReadingAction(deps.pushContext(), { node, before, action: input.action as ReadingAction, eventId, now });
      }
      if (input.action !== 'soon')
        deps.logOperation(node.id, eventId, session.id, kind, now, beforeOperation, deps.stateRow(node, session.mode)!);
    });
  } catch (error) {
    deps.invalidate();
    throw error;
  }
  if (kind === 'fsrs') deps.setLastGraded({ id: node.id, at: now });
  session.submitted.add(eventId);
  if (input.action === 'soon') session.queue.push(node.id);
  else {
    session.history.push(eventId);
    session.completed++;
  }
  deps.invalidate();
  deps.next(session);
  return deps.snapshotSession(session);
}

export interface UndoSubmitDeps {
  repository: Repository;
  now: () => number;
  findSession: (id: string) => SessionState | null;
  sessionByMode: (mode: 'cards' | 'reading') => SessionState | null;
  invalidate: () => void;
  matchesMode: (node: Material, session: SessionState, row?: Row | null) => boolean;
  stateRow: (node: Material, mode: 'cards' | 'reading') => Row | undefined;
  blockedIds: () => Set<string>;
  snapshotSession: (session: SessionState) => StudySnapshot;
  refreshSession: (session: SessionState) => StudySnapshot;
}

export function runUndoSubmission(deps: UndoSubmitDeps, requested: string, sessionId?: string): StudySnapshot | null {
  const event = findUndoableOperation(deps.repository, requested);
  if (!event) throw Error(t('没有可撤销的复习。'));
  if (sessionId && event.session_id !== sessionId) throw Error(t('复习会话已改变。'));
  const mode = event.kind === 'fsrs' ? 'cards' : 'reading';
  const session = deps.findSession(String(event.session_id)) ?? deps.sessionByMode(mode);
  const eventId = String(event.event_id),
    nodeId = String(event.node_id),
    now = deps.now();
  deps.repository.transaction(() => {
    const children = childOperations(deps.repository, eventId);
    if (children.some(child => child.undone_at !== null)) throw Error(t('这批重来已被部分撤销。'));
    restoreOperation(deps.repository, event, now);
    for (const child of children) restoreOperation(deps.repository, child, now);
  });
  deps.invalidate();
  if (!session) return null;
  if (session.id !== event.session_id) session.queue = [];
  const index = session.history.indexOf(eventId);
  if (index >= 0) {
    session.history.splice(index, 1);
    session.completed--;
  }
  const node = deps.repository.getNode(nodeId);
  if (
    node &&
    deps.matchesMode(node, session, deps.stateRow(node, mode)) &&
    (mode !== 'cards' || !deps.blockedIds().has(nodeId))
  ) {
    session.current = nodeId;
    session.token = randomUUID();
    return deps.snapshotSession(session);
  }
  return deps.refreshSession(session);
}

import type { AgainChildCandidate } from '../core/model';

export function listAgainCandidates(repository: Repository, prereqIds: string[]): AgainChildCandidate[] {
  if (!prereqIds.length) return [];
  return repository
    .query(`
    SELECT n.id,n.title,r.revision,r.due_at AS dueAt FROM nodes n JOIN review_cards r ON r.node_id=n.id
    WHERE n.id IN(SELECT value FROM json_each(?)) AND n.study_ready=1 AND r.enabled=1
      AND r.last_review_at IS NOT NULL
    ORDER BY n.position,n.id
  `)
    .all(JSON.stringify(prereqIds)) as unknown as AgainChildCandidate[];
}

export function resolveCheckedAgainChildren(
  repository: Repository,
  prereqIds: string[],
  selection: AgainChildSelection[],
  stateRow: (node: Material, mode: 'cards' | 'reading') => Row | undefined,
): Array<{ node: Material; before: Row }> {
  if (!selection.length) return [];
  const candidates = new Map(listAgainCandidates(repository, prereqIds).map(card => [card.id, card]));
  return selection.map(entry => {
    const candidate = entry && candidates.get(entry.id);
    if (!candidate || candidate.revision !== entry.revision)
      throw Error(t('所选子卡的关系或复习状态已变化，请重新选择。'));
    candidates.delete(candidate.id);
    const node = repository.getNode(candidate.id)!;
    return { node, before: stateRow(node, 'cards')! };
  });
}

export function runRecordForgotten(
  deps: {
    repository: Repository;
    now: () => number;
    stateRow: (node: Material, mode: 'cards' | 'reading') => Row | undefined;
    ready: (id: string, mode: 'cards' | 'reading') => unknown;
    hasLastReview: (row: Row) => boolean;
    operationState: (id: string, row: Row) => Row;
    applyFsrsGrade: (
      node: Material,
      before: Row,
      rating: 1 | 2 | 3 | 4,
      now: number,
      eventId: string,
      details: Record<string, unknown>,
    ) => void;
    logOperation: (
      id: string,
      eventId: string,
      sessionId: string,
      kind: 'fsrs' | 'reading',
      now: number,
      before: Row,
      after: Row,
    ) => void;
    clearQueues: () => void;
    invalidate: () => void;
  },
  id: string,
): string {
  const node = deps.repository.getNode(id);
  if (!node || node.kind !== 'cloze') throw Error(t('请选择检测卡。'));
  const eventId = randomUUID(),
    now = deps.now();
  deps.repository.transaction(() => {
    const before = deps.stateRow(node, 'cards');
    if (!before?.enabled || !deps.ready(id, 'cards') || !deps.hasLastReview(before))
      throw Error(t('只有已复习且未暂停的检测卡可以记录遗忘。'));
    const previous = deps.operationState(id, before);
    deps.applyFsrsGrade(node, before, Rating.Again, now, eventId, { source: 'directory_forgotten' });
    deps.logOperation(id, eventId, 'directory-forgotten', 'fsrs', now, previous, deps.stateRow(node, 'cards')!);
  });
  deps.clearQueues();
  deps.invalidate();
  return eventId;
}

import {
  DEFAULT_SETTINGS,
  normalizeReviewOverrides,
  normalizeSettings,
  normalizeShortcuts,
  type StudySettings,
} from '../core/settings';
import { DeckProfiles } from '../folders/decks';
import { isReviewDeckId } from '../core/model';

export interface ConfigSaveDeps {
  repository: Repository;
  now: () => number;
  getSettings: () => StudySettings;
  setSettings: (next: StudySettings) => void;
  getProfiles: () => DeckProfiles;
  setProfiles: (next: DeckProfiles) => void;
  prepareProfiles: (profiles: DeckProfiles) => Promise<void>;
  schedulerSettingsChanged: (profiles: DeckProfiles) => boolean;
  invalidate: () => void;
  clearQueues: () => void;
  rescheduleCards: (folderId: string | null) => void;
}

export async function runSaveDeckConfig(deps: ConfigSaveDeps, input: { folderId: string; overrides: unknown }) {
  deps.getProfiles().configuration(input.folderId);
  const overrides = normalizeReviewOverrides(input.overrides);
  const profiles = new DeckProfiles(deps.repository, deps.getSettings(), { folderId: input.folderId, overrides });
  await deps.prepareProfiles(profiles);
  if (overrides)
    deps.repository
      .query(
        'INSERT INTO deck_settings(folder_id,overrides,updated_at) VALUES(?,?,?) ON CONFLICT(folder_id) DO UPDATE SET overrides=excluded.overrides,updated_at=excluded.updated_at',
      )
      .run(input.folderId, JSON.stringify(overrides), deps.now());
  else deps.repository.query('DELETE FROM deck_settings WHERE folder_id=?').run(input.folderId);
  const reschedule = deps.getSettings().rescheduleOnChange && deps.schedulerSettingsChanged(profiles);
  deps.setProfiles(profiles);
  deps.invalidate();
  deps.clearQueues();
  if (reschedule && isReviewDeckId(input.folderId)) deps.rescheduleCards(input.folderId);
  return profiles.configuration(input.folderId);
}

export async function runSaveConfig(deps: ConfigSaveDeps, input: { settings: unknown; shortcuts: unknown }) {
  const previous = deps.getSettings();
  const settings = normalizeSettings(input.settings),
    shortcuts = normalizeShortcuts(input.shortcuts);
  const profiles = new DeckProfiles(deps.repository, settings);
  await deps.prepareProfiles(profiles);
  const now = deps.now();
  deps.repository.transaction(() => {
    deps.repository.setSetting('studySettings', settings);
    deps.repository.setSetting('shortcuts', { ...shortcuts, creationShortcutVersion: 1 });
    deps.repository.setSetting('fontSize', settings.fontSize);
    deps.repository.setSetting('theme', settings.theme);
    deps.repository.recordSyncedSettingChanges(previous, settings, now);
  });
  const reschedule = settings.rescheduleOnChange && deps.schedulerSettingsChanged(profiles);
  deps.setSettings(settings);
  deps.setProfiles(profiles);
  deps.invalidate();
  deps.clearQueues();
  if (reschedule) deps.rescheduleCards(null);
}

export async function runReloadSettings(deps: ConfigSaveDeps) {
  const stored = deps.repository.getSetting('studySettings') as Record<string, unknown> | null;
  const settings = normalizeSettings({
    ...DEFAULT_SETTINGS,
    ...(stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {}),
    fontSize: deps.repository.getSetting('fontSize') || DEFAULT_SETTINGS.fontSize,
    theme: deps.repository.getSetting('theme') || DEFAULT_SETTINGS.theme,
  });
  const profiles = new DeckProfiles(deps.repository, settings);
  await deps.prepareProfiles(profiles);
  const reschedule = settings.rescheduleOnChange && deps.schedulerSettingsChanged(profiles);
  deps.setSettings(settings);
  deps.setProfiles(profiles);
  deps.invalidate();
  deps.clearQueues();
  if (reschedule) deps.rescheduleCards(null);
}
