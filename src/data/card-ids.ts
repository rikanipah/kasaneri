/** 单张建卡和批量导入共用的 Rust 编码桥。 */
import { callRustDomain } from '../core/rust-core';

export function newCardId(diary: boolean): string {
  return callRustDomain<string[]>('newCardIds', { diary, count: 1 })[0];
}

/** 每次导入独享一批编码，不跨操作缓存未用编码。 */
export function importCardIds(): () => string {
  let ids: string[] = [];
  let index = 0;
  return () => {
    if (index === ids.length) {
      ids = callRustDomain<string[]>('newCardIds', { diary: false, count: 256 });
      index = 0;
    }
    return ids[index++];
  };
}
