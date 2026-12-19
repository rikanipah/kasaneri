/** 基于父版本修订文字，显式声明后允许移除引用或将一张原图追加到另一面。 */
import { complexImageMarkers } from '../../core/complex-image-markers';
import { isVersionId, makeContentVersion, type ContentVersion } from '../content-sync';

function allowedLayout(before: string[][], after: string[][]) {
  // 每一面只能按原顺序删减。跨面时只允许一次移动，不可改变宽度或遮挡信息。
  if (
    before.every((list, side) => {
      let i = 0;
      for (const token of list) if (after[side][i] === token) i++;
      return i === after[side].length;
    })
  )
    return true;
  return before.some((list, side) =>
    list.some((token, index) => {
      const next = before.map(items => items.slice());
      next[side].splice(index, 1);
      next[1 - side].push(token);
      return JSON.stringify(next) === JSON.stringify(after);
    }),
  );
}

export async function receiveImageText(
  input: {
    parent?: unknown;
    node?: unknown;
    title?: unknown;
    content?: unknown;
    answer?: unknown;
    imageLayout?: unknown;
  },
  call: <T = unknown>(action: string, payload?: unknown) => Promise<T>,
) {
  if (!input || typeof input !== 'object') return null;
  const { parent, node, title, content, answer } = input;
  if (
    !isVersionId(parent) ||
    typeof node !== 'string' ||
    !node ||
    typeof title !== 'string' ||
    typeof content !== 'string' ||
    typeof answer !== 'string'
  )
    return null;
  const [base] = await call<ContentVersion[]>('syncContentRead', { ids: [parent] });
  if (!base?.value || base.nodeId !== node || base.id !== parent || base.value.kind === 'folder') return null;
  const value = { ...base.value, title, content, answer };
  const original = complexImageMarkers(base.value);
  const edited = complexImageMarkers(value);
  if (!original?.flat().length || !edited) return null;
  if (JSON.stringify(original) !== JSON.stringify(edited)) {
    if (
      input.imageLayout !== true ||
      !allowedLayout(
        original.map(side => side.map(m => m.raw)),
        edited.map(side => side.map(m => m.raw)),
      )
    )
      return null;
  }
  if (title === base.value.title && content === base.value.content && answer === base.value.answer) return null;
  const version = makeContentVersion(node, [parent], value, Date.now());
  await call('syncContentReceive', { versions: [version] });
  await call('syncContentApply', {});
  return { id: version.id };
}
