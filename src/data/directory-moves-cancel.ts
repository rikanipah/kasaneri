/** 批量目录移动的取消检查随请求传递，不进入持久化 payload。 */
export type MoveCancelCheck = (committing?: boolean) => void;
const MOVE_CANCEL_CHECK: unique symbol = Symbol('moveCancelCheck');
type CancelPayload = { [MOVE_CANCEL_CHECK]?: MoveCancelCheck };
export function withMoveCancelCheck(payload: unknown, check: MoveCancelCheck): unknown {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const target = payload as CancelPayload;
  return { ...target, [MOVE_CANCEL_CHECK]: check };
}
export function moveCancelCheck(payload: unknown): MoveCancelCheck | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const check = (payload as CancelPayload)[MOVE_CANCEL_CHECK];
  return typeof check === 'function' ? check : undefined;
}
