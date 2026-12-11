/** 学习生命周期自治子包：卡片登记、启停、留存、搁置、重排、改型与记忆重置。 */
import type { Material } from '../../core/model';
import {
  buryCardRecord,
  buryRelatedCards,
  cleanupExpiredBuriedTags,
  registerStudyCard,
  restoreEnabledBatch,
  setCardEnabled,
  setCardHold,
  setCardPushEnabled,
  unburyCard,
} from './enrollment';
import type { LifecycleEnv } from './env';
import { changeCardKind, clearCardMemoryHistory, rescheduleCards, resetCardMemory } from './mutations';

export type { BuryChange } from './enrollment';
export type { LifecycleEnv } from './env';

export class StudyLifecycle {
  constructor(private readonly env: LifecycleEnv) {}

  register(id: string, reviewDeckId?: string): void {
    registerStudyCard(this.env, id, reviewDeckId);
  }

  setEnabled(id: string, enabled: boolean, memoryMode?: 'preserve' | 'new') {
    return setCardEnabled(this.env, id, enabled, memoryMode);
  }

  setEnabledBatch(ids: string[], enabled: boolean) {
    return ids.map(id => this.setEnabled(id, enabled));
  }

  restoreEnabledBatch(changes: Parameters<typeof restoreEnabledBatch>[1], preserveBurial?: boolean) {
    return restoreEnabledBatch(this.env, changes, preserveBurial);
  }

  setPushEnabled(id: string, enabled: boolean) {
    return setCardPushEnabled(this.env, id, enabled);
  }

  setHold(id: string, hold: boolean) {
    return setCardHold(this.env, id, hold);
  }

  buryCard(id: string) {
    return buryCardRecord(this.env, id);
  }

  unburyCard(id: string) {
    return unburyCard(this.env, id);
  }

  buryRelated(node: Material, at: number) {
    return buryRelatedCards(this.env, node, at);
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

  resetMemory(id: string) {
    return resetCardMemory(this.env, id);
  }

  clearMemoryHistory(id: string) {
    return clearCardMemoryHistory(this.env, id);
  }
}
