/** 缩进引导列计算（公式缩进与行内缩进共用）。 */

export const indentationWidth = 4;

/** 缩进列数对应的最后一条引导列（无引导返回 -1）。 */
export function lastIndentGuideColumn(columns: number): number {
  return (Math.ceil(columns / indentationWidth) - 1) * indentationWidth;
}
