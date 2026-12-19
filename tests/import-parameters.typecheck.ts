// 参数迁移只允许既定查询和设置键，不能越权修改卡片或设备配置。
import type { Repository } from '../src/data/database';
import type { applyAnkiParameters } from '../src/data/transfer/import-anki-parameters';
import type { bindStudyWriter, adoptStudyParameters, copySelectedParameters, validateImportedDecks } from '../src/data/transfer/import-parameters';

export function verifyImportPorts(
  repository: Repository,
  [source, target]: Parameters<typeof copySelectedParameters>,
  [snapshot, merge]: Parameters<typeof adoptStudyParameters>,
  [decks]: Parameters<typeof validateImportedDecks>,
  [anki]: Parameters<typeof applyAnkiParameters>,
) {
  source.query('SELECT overrides,updated_at FROM deck_settings WHERE folder_id=?').get('deck');
  target.setSetting('dailyLimitValuesV1', true);
  merge({ desiredRetention: 0.9 });
  anki.query('SELECT overrides FROM deck_settings WHERE folder_id=?').get('deck');
  // @ts-expect-error 选卡源不得写回设置。
  source.setSetting('studySettings', {});
  // @ts-expect-error 源库不能直接执行 SQL。
  source.db.exec('DELETE FROM nodes');
  // @ts-expect-error 读取参数的语句不开放 run。
  snapshot.prepare("SELECT value FROM settings WHERE key='studySettings'").run();
  // @ts-expect-error 校验只允许读取参数、目录及表结构。
  decks.prepare('DELETE FROM review_cards');
  // @ts-expect-error 目标仅允许写入选中牌组的参数。
  target.query('DELETE FROM nodes');
  // @ts-expect-error 不能携带设备设置。
  target.setSetting('diaryFolder', {});
  // @ts-expect-error 合库不允许替换同步配置。
  merge.setSetting('sync', {});
  // @ts-expect-error Anki 参数不得重排已有卡片。
  anki.query('UPDATE review_cards SET due_at=0');
  // @ts-expect-error 选卡源不能取得整个数据库。
  const full: Repository = source;
  return { full, valid: repository satisfies typeof source & typeof target & Parameters<typeof bindStudyWriter>[0] & typeof anki };
}
