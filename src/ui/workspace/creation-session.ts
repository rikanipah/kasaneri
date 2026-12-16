/** 待办会话内直接制卡的凭据透传、快照接纳与撤销刷新辅助。 */
import type { StudySnapshot } from '../../core/model';

export type ReadingSessionCredential = { sessionId: string; token: string };

export interface CreationSessionView {
  study: StudySnapshot | null;
  present(): Promise<void>;
  applyPresentation(): void;
}

export interface CreateSourcePayload {
  kind?: string;
  parentId?: string | null;
  sourceId?: string;
  wrapId?: string;
}

/** 与 Worker 直接制卡来源口径一致：sourceId → wrapId → 非文件夹 parentId。 */
export function directCreateSourceId(payload: CreateSourcePayload): string | null {
  if (!payload.kind || payload.kind === 'folder') return null;
  return payload.sourceId ?? payload.wrapId ?? payload.parentId ?? null;
}

export function readingSessionCredential(
  study: StudySnapshot | null,
  payload: CreateSourcePayload,
): ReadingSessionCredential | undefined {
  const sourceId = directCreateSourceId(payload);
  if (!sourceId || !study || study.mode !== 'reading' || study.item?.kind !== 'reading') return undefined;
  if (study.item.id !== sourceId || !study.item.token) return undefined;
  return { sessionId: study.sessionId, token: study.item.token };
}

/** 仅当直接来源卡正是活动待办会话在手卡时附带会话凭据，其余情况原样发送。 */
export function withReadingSession<T extends CreateSourcePayload>(
  study: StudySnapshot | null,
  payload: T,
): T & { readingSession?: ReadingSessionCredential } {
  const readingSession = readingSessionCredential(study, payload);
  return readingSession ? { ...payload, readingSession } : payload;
}

/** 接纳 Worker 返回的刷新快照并刷新状态栏/控件，不重新打开卡片。 */
export function adoptStudySnapshot(session: CreationSessionView, study: StudySnapshot | undefined): boolean {
  if (!study || !session.study) return false;
  session.study = study;
  session.applyPresentation();
  return true;
}

/** 撤销制卡后接纳刷新快照：仍停在当前卡时不重新打开，避免丢失编辑位置。 */
export async function applyUndoneSession(
  session: CreationSessionView,
  study: StudySnapshot | undefined,
  currentCardId: string | null,
  reload: () => Promise<StudySnapshot | undefined>,
): Promise<void> {
  if (!session.study) return;
  const next = study ?? (await reload());
  if (!next) return;
  session.study = next;
  if (next.item?.id === currentCardId) session.applyPresentation();
  else await session.present();
}
