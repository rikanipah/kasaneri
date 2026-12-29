/** 复习专用的最低间隔规则。 */
import { getRustCore } from '../../core/rust-core';
import { constrainedFuzzBounds } from '../../core/study-fuzz';
export { constrainedFuzzBounds, fuzzBounds, fuzzDelta, stableRandom } from '../../core/study-fuzz';

export function minimumReviewFuzzInterval(interval: number, previous: number, maximum: number): number {
  const core = getRustCore();
  if (core && Number.isFinite(interval) && Number.isSafeInteger(previous) && Number.isSafeInteger(maximum)) {
    return core.minimumReviewFuzzInterval(interval, previous, maximum);
  }
  const rounded = Math.round(interval);
  const [, upper] = constrainedFuzzBounds(interval, 1, maximum);
  if (rounded > previous) return previous + 1;
  if (previous <= upper) return previous;
  return 0;
}
