/** 学习域唯一 SQL 读写仓储门面与持久化记录类型导出。 */
export * from './deck-scope';
export * from './sql-rows';
export * from './analytics-sql';
export * from './review-buckets-sql';
export * from './card-replay-sql';
export * from './clear-exchange-sql';
export * from './quota-sql';
export * from './lifecycle-sql';
export * from './kind-origin-sql';
export * from './kind-reading-points';
export * from './review-chain-sql';
export * from './queue-undo-sql';
import type { Repository } from '../../core/model';
import { loadNormalizedStudySettings, seedMissingStudyCards } from './bootstrap';
import {
  clearBuriedOnGrade,
  insertStudyOperation,
  type InsertStudyOperationInput,
  type LeechEffectRecord,
  undoBurySchedule,
  undoPauseSchedule,
  updateNodePriority,
  updateReadingPosition,
  withOperationSnapshot,
  writeFsrsGradeResult,
  type WriteFsrsGradeInput,
} from './mutations';
import {
  countActiveLapses,
  getRawReadingStateRow,
  getRawReviewCardRow,
  getReadingState,
  getReviewCard,
  getReviewDeckId,
  hasLeechTag,
  isNodePushReady,
  isNodeStudyReady,
  isReadingDismissed,
  isReviewCardEnabled,
  nextReadingDueAt,
  queryCardLocation,
  queryFilteredClozeIds,
} from './queries';
import type { FilteredClozeFilter } from './records';

export * from './bootstrap';
export * from './mutations';
export * from './queries';
export * from './records';

export class StudyStore {
  constructor(readonly repository: Repository) {}

  loadNormalizedSettings() {
    return loadNormalizedStudySettings(this.repository);
  }

  seedMissingCards(registerCard: (id: string) => void): void {
    seedMissingStudyCards(this.repository, registerCard);
  }

  getReviewCard(id: string) {
    return getReviewCard(this.repository, id);
  }

  getReadingState(id: string) {
    return getReadingState(this.repository, id);
  }

  getRawReviewCardRow(id: string) {
    return getRawReviewCardRow(this.repository, id);
  }

  getRawReadingStateRow(id: string) {
    return getRawReadingStateRow(this.repository, id);
  }

  getReviewDeckId(id: string): string {
    return getReviewDeckId(this.repository, id);
  }

  isReviewCardEnabled(id: string): boolean {
    return isReviewCardEnabled(this.repository, id);
  }

  isNodeStudyReady(id: string): boolean {
    return isNodeStudyReady(this.repository, id);
  }

  isNodePushReady(id: string): boolean {
    return isNodePushReady(this.repository, id);
  }

  isReadingDismissed(id: string): boolean {
    return isReadingDismissed(this.repository, id);
  }

  hasLeechTag(id: string): boolean {
    return hasLeechTag(this.repository, id);
  }

  countActiveLapses(id: string): number {
    return countActiveLapses(this.repository, id);
  }

  queryCardLocation(id: string) {
    return queryCardLocation(this.repository, id);
  }

  queryFilteredClozeIds(filter: FilteredClozeFilter, now: number): string[] {
    return queryFilteredClozeIds(this.repository, filter, now);
  }

  updateNodePriority(id: string, priority: number | null): boolean {
    return updateNodePriority(this.repository, id, priority);
  }

  updateReadingPosition(id: string, position: number): void {
    updateReadingPosition(this.repository, id, position);
  }

  clearBuriedOnGrade(nodeId: string, now: number): void {
    clearBuriedOnGrade(this.repository, nodeId, now);
  }

  undoPauseSchedule(now: () => number, change: Parameters<typeof undoPauseSchedule>[2]): boolean {
    return undoPauseSchedule(this.repository, now, change);
  }

  undoBurySchedule(now: () => number, change: Parameters<typeof undoBurySchedule>[2], errorMessage: string): void {
    undoBurySchedule(this.repository, now, change, errorMessage);
  }

  nextReadingDueAt(folderId: string | null): number | null {
    return nextReadingDueAt(this.repository, folderId);
  }

  withOperationSnapshot(id: string, row: object): object {
    return withOperationSnapshot(this.repository, id, row);
  }

  insertStudyOperation(input: InsertStudyOperationInput): void {
    insertStudyOperation(this.repository, input);
  }

  writeFsrsGradeResult(input: WriteFsrsGradeInput): { reviewEnabled: number; leechEffect?: LeechEffectRecord } {
    return writeFsrsGradeResult(this.repository, input);
  }
}
