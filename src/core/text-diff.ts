/** 计算两段文本的多处精确差异分段，保护 UTF-16 代理对并限制大文本对比成本。 */

export interface DiffSegment {
  text: string;
  changed: boolean;
}

const MAX_LCS_CELLS = 40_000;

function pushSegment(out: DiffSegment[], text: string, changed: boolean): void {
  if (!text) return;
  const last = out.at(-1);
  if (last && last.changed === changed) last.text += text;
  else out.push({ text, changed });
}

function charDiff(text: string, other: string, out: DiffSegment[]): void {
  if (!text) return;
  if (text === other) {
    pushSegment(out, text, false);
    return;
  }
  if (!other) {
    pushSegment(out, text, true);
    return;
  }
  let start = 0;
  let end = 0;
  const limit = Math.min(text.length, other.length);
  while (start < limit && text.charCodeAt(start) === other.charCodeAt(start)) start++;
  while (end < limit - start && text.charCodeAt(text.length - 1 - end) === other.charCodeAt(other.length - 1 - end)) {
    end++;
  }
  if (start > 0 && /[\uD800-\uDBFF]/.test(text[start - 1])) start--;
  if (end > 0 && /[\uDC00-\uDFFF]/.test(text[text.length - end])) end--;
  pushSegment(out, text.slice(0, start), false);
  pushSegment(out, text.slice(start, text.length - end), true);
  pushSegment(out, text.slice(text.length - end), false);
}

function splitLines(value: string): string[] {
  return value.match(/[^\n]*\n|[^\n]+/g) ?? [];
}

export function diffTextSegments(text: string, other: string): DiffSegment[] {
  const out: DiffSegment[] = [];
  if (!text) return out;
  if (text === other) return [{ text, changed: false }];
  if (!other) return [{ text, changed: true }];
  if (!text.includes('\n') && !other.includes('\n')) {
    charDiff(text, other, out);
    return out;
  }
  const left = splitLines(text);
  const right = splitLines(other);
  let prefix = 0;
  while (prefix < left.length && prefix < right.length && left[prefix] === right[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < left.length - prefix &&
    suffix < right.length - prefix &&
    left[left.length - 1 - suffix] === right[right.length - 1 - suffix]
  ) {
    suffix++;
  }
  for (let i = 0; i < prefix; i++) pushSegment(out, left[i], false);
  const aLen = left.length - prefix - suffix;
  const bLen = right.length - prefix - suffix;
  if (aLen > 0) {
    if (bLen <= 0) {
      for (let i = 0; i < aLen; i++) pushSegment(out, left[prefix + i], true);
    } else if (aLen * bLen <= MAX_LCS_CELLS) {
      const cols = bLen + 1;
      const dp = new Int32Array((aLen + 1) * cols);
      for (let i = aLen - 1; i >= 0; i--) {
        for (let j = bLen - 1; j >= 0; j--) {
          dp[i * cols + j] =
            left[prefix + i] === right[prefix + j]
              ? dp[(i + 1) * cols + j + 1] + 1
              : Math.max(dp[(i + 1) * cols + j], dp[i * cols + j + 1]);
        }
      }
      let i = 0;
      let j = 0;
      let leftHunk = '';
      let rightHunk = '';
      const flushHunk = () => {
        if (!leftHunk) {
          rightHunk = '';
          return;
        }
        charDiff(leftHunk, rightHunk, out);
        leftHunk = '';
        rightHunk = '';
      };
      while (i < aLen && j < bLen) {
        if (left[prefix + i] === right[prefix + j]) {
          flushHunk();
          pushSegment(out, left[prefix + i], false);
          i++;
          j++;
        } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
          leftHunk += left[prefix + i++];
        } else {
          rightHunk += right[prefix + j++];
        }
      }
      while (i < aLen) leftHunk += left[prefix + i++];
      while (j < bLen) rightHunk += right[prefix + j++];
      flushHunk();
    } else {
      charDiff(
        left.slice(prefix, left.length - suffix).join(''),
        right.slice(prefix, right.length - suffix).join(''),
        out,
      );
    }
  }
  for (let i = left.length - suffix; i < left.length; i++) pushSegment(out, left[i], false);
  return out;
}
