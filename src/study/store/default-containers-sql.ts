/** 取消设立三区内置默认容器前的清空核验 SQL。 */
import { defaultContainerNonEmptyError, type DefaultContainerFlags } from '../../core/default-containers';
import type { Repository } from '../../core/model';

type DefaultContainerCountReader = {
  readonly query: (sql: `SELECT ${string}`) => Pick<ReturnType<Repository['query']>, 'get'>;
};

export function assertDefaultContainersCanDisable(
  repository: DefaultContainerCountReader,
  before: DefaultContainerFlags,
  after: DefaultContainerFlags,
): void {
  if (before.todo && !after.todo) {
    const count = Number(
      repository
        .query(
          "SELECT COUNT(*) AS n FROM nodes WHERE (parent_id='folder:unfiled' OR folder_id='folder:unfiled') AND id<>'folder:unfiled' AND deleted_at IS NULL",
        )
        .get()?.n ?? 0,
    );
    if (count > 0) throw defaultContainerNonEmptyError('todo', count);
  }
  if (before.review && !after.review) {
    const subDecks = Number(
      repository
        .query("SELECT COUNT(*) AS n FROM review_decks WHERE parent_id='review-deck:default' AND deleted_at IS NULL")
        .get()?.n ?? 0,
    );
    const cards = Number(
      repository
        .query(
          "SELECT COUNT(*) AS n FROM review_cards r JOIN nodes n ON n.id=r.node_id WHERE r.review_deck_id='review-deck:default' AND n.kind='cloze' AND n.deleted_at IS NULL",
        )
        .get()?.n ?? 0,
    );
    if (subDecks + cards > 0) throw defaultContainerNonEmptyError('review', subDecks + cards);
  }
  if (before.system && !after.system) {
    const subFolders = Number(
      repository
        .query(
          "SELECT COUNT(*) AS n FROM system_folders WHERE parent_id='system-folder:default' AND deleted_at IS NULL",
        )
        .get()?.n ?? 0,
    );
    const cards = Number(
      repository
        .query(
          "SELECT COUNT(*) AS n FROM system_cards m JOIN nodes n ON n.id=m.node_id WHERE m.folder_id='system-folder:default' AND n.kind='material' AND n.deleted_at IS NULL",
        )
        .get()?.n ?? 0,
    );
    if (subFolders + cards > 0) throw defaultContainerNonEmptyError('system', subFolders + cards);
  }
}
