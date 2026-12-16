/** 校验直接制卡携带的待办会话凭据是否仍对应活动会话与在手卡。 */
import { t } from '../../core/i18n';
import type { ReadingCredential, ReadingSessionState } from './types';

export type { ReadingCredential } from './types';

export function verifyCard(session: ReadingSessionState | null, sourceId: string, credential: ReadingCredential): void {
  if (!session || session.mode !== 'reading' || session.id !== credential.sessionId) {
    throw Error(t('复习会话已改变。'));
  }
  if (session.current !== sourceId || session.token !== credential.token) throw Error(t('这张卡片已经提交。'));
}
