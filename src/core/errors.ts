/**
 * 把 catch 到的任意值转成一行可显示的文字。
 * 界面里 7 处都在重复写 `reason instanceof Error ? reason.message : String(reason)`。
 */
export function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}
