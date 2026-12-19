import { getLocale, type Locale } from '../core/i18n';
import type { Repository } from './database';
import { ONBOARDING_TOPICS } from './onboarding';
import legacyTopics from './onboarding/legacy-v1.json';

/** 引导内容的写入标记：新库写入一次，旧库刷新一次，之后不再改动用户的卡片。 */
const SEED_FLAG = 'seedLibraryV2';

const LEGACY_SEED_FLAG = 'seedLibraryV1';

const COUNT_USER_CARDS =
  "SELECT count(*) n FROM nodes WHERE deleted_at IS NULL AND id NOT IN ('folder:unfiled','folder:recovered')";
const CLEAR_UNDO = 'DELETE FROM creation_undo WHERE node_id=?';
const FIND_LEGACY = "SELECT id,revision FROM nodes WHERE kind='topic' AND title=? AND content=? AND deleted_at IS NULL";

type Query<Sql extends string, Method extends 'get' | 'all' | 'run'> = {
  readonly query: (sql: Sql) => Pick<ReturnType<Repository['query']>, Method>;
};
type UserCardReader = Query<typeof COUNT_USER_CARDS, 'get'>;
type SeedWriter = {
  readonly transaction: (fn: () => void) => void;
  readonly setSetting: (key: typeof SEED_FLAG, value: true) => void;
};
type FreshSeed = SeedWriter &
  Query<typeof CLEAR_UNDO, 'run'> & {
    readonly ensureDefaultFolder: () => string;
    readonly create: (input: { parentId: string; kind: 'topic'; title: string; content: string }) => {
      readonly node: { readonly id: string };
    };
  };
type LegacySeed = SeedWriter &
  Query<typeof FIND_LEGACY, 'all'> & {
    readonly rename: (id: string, title: string) => void;
    readonly save: (input: { id: string; revision: number; content: string; answer: '' }) => void;
  };
type SeedStore = UserCardReader &
  FreshSeed &
  LegacySeed & {
    readonly getSetting: (key: typeof SEED_FLAG | typeof LEGACY_SEED_FLAG) => unknown;
  };

const locale = (): Locale => (getLocale() === 'en' ? 'en' : 'zh-CN');

function userCardCount(repository: UserCardReader): number {
  return Number(repository.query(COUNT_USER_CARDS).get()!.n);
}

function seedFreshLibrary(repository: FreshSeed, register: (id: string) => void): void {
  const folderId = repository.ensureDefaultFolder();
  const language = locale();
  repository.transaction(() => {
    for (const topic of ONBOARDING_TOPICS) {
      const created = repository.create({
        parentId: folderId,
        kind: 'topic',
        title: topic.title[language],
        content: topic.content[language],
      });
      repository.query(CLEAR_UNDO).run(created.node.id);
      register(created.node.id);
    }
    repository.setSetting(SEED_FLAG, true);
  });
}

function refreshLegacySeed(repository: LegacySeed): void {
  const language = locale();
  repository.transaction(() => {
    for (let index = 0; index < legacyTopics.length && index < ONBOARDING_TOPICS.length; index++) {
      const previous = legacyTopics[index],
        topic = ONBOARDING_TOPICS[index];
      const rows = repository.query(FIND_LEGACY).all(previous.title, previous.content);
      for (const row of rows) {
        const id = String(row.id);
        repository.rename(id, topic.title[language]);
        repository.save({ id, revision: Number(row.revision), content: topic.content[language], answer: '' });
      }
    }
    repository.setSetting(SEED_FLAG, true);
  });
}

export function seedDefaultLibrary(repository: SeedStore, register: (id: string) => void): boolean {
  if (repository.getSetting(SEED_FLAG)) return false;
  if (userCardCount(repository) === 0) {
    seedFreshLibrary(repository, register);
    return true;
  }
  if (repository.getSetting(LEGACY_SEED_FLAG)) {
    refreshLegacySeed(repository);
    return true;
  }

  repository.setSetting(SEED_FLAG, true);
  return false;
}
