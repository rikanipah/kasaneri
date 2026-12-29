/** 学习生命周期自治子包：卡片登记、启停、留存、搁置、重排、改型与记忆重置。 */
import { setTodoBuried } from './todo-burial';
import { bindClearExchange } from '../clear-exchange';
import { assertHoldBatchAllowed } from '../../core/hold-guard';
import type { KindChangeUndoSnapshot, Material } from '../../core/model';
import {
  type EnrollmentMemoryMode,
  type EnrollmentPreview,
  previewEnrollment,
  registerStudyCard,
  restoreEnabledBatch,
  setCardEnabled,
  setCardEnabledBatch,
  setCardPushEnabled,
} from './enrollment';
import { buryCardRecord, buryRelatedCards, cleanupExpiredBuriedTags, setCardHold, unburyCard } from './hold-burial';
import { applyBatchChanges, type Change, planReschedule } from './reschedule';
import { resetCardMemory, resetCardTodo, resetCardTodoBatch, clearCardMemoryHistory } from './resets';
import type { LifecycleEnv } from './env';
import { changeCardKind, rescheduleCards, undoCardKindChange } from './mutations';

export type { EnrollmentMemoryMode, EnrollmentPreview } from './enrollment';
export type { BuryChange } from './hold-burial';
export type { LifecycleEnv } from './env';

export type BatchCommit = [
  candidate: Parameters<LifecycleEnv['pool']['planBatch']>[0][number],
  changes: Change[],
  verify: () => void,
  checkpoint: () => void,
];

export class StudyLifecycle {
  constructor(private readonly env: LifecycleEnv) {
    bindClearExchange(env.store.repository, marker => clearCardMemoryHistory(env, marker.cardId, marker));
  }

  planReschedule(pool: LifecycleEnv['pool'], folderId: string | null, now: number, decks: string[]) {
    return planReschedule({ ...this.env, pool }, folderId, now, decks);
  }

  commitBatchGroup(applied: () => void, ...[candidate, changes, verify, checkpoint]: BatchCommit) {
    const { folderId, fsrsWeights, fsrsVersion } = structuredClone(candidate);
    const rows = structuredClone(changes);
    return this.env.pool.saveOptimization(folderId, fsrsWeights, verify, checkpoint, applied, {
      fsrsVersion,
      apply: at => applyBatchChanges(this.env, rows, at),
    });
  }

  register(id: string, reviewDeckId?: string): void {
    registerStudyCard(this.env, id, reviewDeckId);
  }

  setEnabled(id: string, enabled: boolean, memoryMode?: EnrollmentMemoryMode) {
    return setCardEnabled(this.env, id, enabled, memoryMode);
  }

  previewEnrollment(ids: string[]): EnrollmentPreview {
    return previewEnrollment(this.env, ids);
  }

  setEnabledBatch(
    ids: string[],
    enabled: boolean,
    decisions?: Record<string, EnrollmentMemoryMode>,
    check?: (committing?: boolean) => void,
  ) {
    return this.env.store.repository.transaction(() => {
      const { cardIds, holdIds } = this.env.store.repository.directory.listActiveCardHoldState(ids);
      assertHoldBatchAllowed(cardIds, holdIds, 'enable');
      return setCardEnabledBatch(this.env, ids, enabled, decisions, check);
    });
  }

  restoreEnabledBatch(changes: Parameters<typeof restoreEnabledBatch>[1], preserveBurial?: boolean) {
    return restoreEnabledBatch(this.env, changes, preserveBurial);
  }

  setTodoBuried(id: string, buried: boolean, undoEventId?: string) {
    return setTodoBuried(this.env, id, buried, undoEventId);
  }

  setPushEnabled(id: string, enabled: boolean) {
    return setCardPushEnabled(this.env, id, enabled);
  }

  setHold(id: string, hold: boolean, groupId?: string, undoId?: string, size = 1) {
    return setCardHold(this.env, id, hold, groupId, undoId, size);
  }

  buryCard(id: string) {
    return buryCardRecord(this.env, id);
  }

  unburyCard(id: string) {
    return unburyCard(this.env, id);
  }

  buryRelated(node: Material, at: number, exceptParentId?: string) {
    return buryRelatedCards(this.env, node, at, exceptParentId);
  }

  cleanupExpiredBuriedTags(at: number): void {
    cleanupExpiredBuriedTags(this.env, at);
  }

  rescheduleCards(folderId: string | null): number {
    return rescheduleCards(this.env, folderId);
  }

  changeKind(id: string, kind: 'topic' | 'material' | 'cloze') {
    return changeCardKind(this.env, id, kind);
  }

  undoChangeKind(undo: KindChangeUndoSnapshot) {
    return undoCardKindChange(this.env, undo);
  }

  changeKindBatch(ids: string[], kind: 'topic' | 'material' | 'cloze') {
    return this.env.store.repository.transaction(() => {
      const { cardIds, holdIds } = this.env.store.repository.directory.listActiveCardHoldState(ids);
      assertHoldBatchAllowed(cardIds, holdIds, 'changeKind');
      return ids.map(id => changeCardKind(this.env, id, kind));
    });
  }

  resetMemory(id: string) {
    return resetCardMemory(this.env, id);
  }

  resetTodo(id: string) {
    return resetCardTodo(this.env, id);
  }

  resetTodoBatch(ids: string[], check?: (committing?: boolean) => void) {
    return resetCardTodoBatch(this.env, ids, check);
  }

  clearMemoryHistory(id: string) {
    return clearCardMemoryHistory(this.env, id);
  }
}
export { recordExcerpt, undoExcerpt } from './excerpt-sync';
