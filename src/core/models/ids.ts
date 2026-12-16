/** 定义领域强类型品牌标识（Brand ID）与运行时类型守卫。 */

export type ReviewDeckId = `review-deck:${string}`;
export type SystemFolderId = `system-folder:${string}`;

export const DEFAULT_REVIEW_DECK_ID: ReviewDeckId = 'review-deck:default';
export const DEFAULT_SYSTEM_FOLDER_ID: SystemFolderId = 'system-folder:default';

export function isReviewDeckId(id: string): id is ReviewDeckId {
  return id.startsWith('review-deck:');
}

export function isSystemFolderId(id: string): id is SystemFolderId {
  return id.startsWith('system-folder:');
}
