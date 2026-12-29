/** 用实际排程的单精度状态计算同批 FSRS-6 样本的近期加权损失和分桶误差（优先走共享 Rust 核心 core-rs）。 */
import { fsrs6Float32ForgettingCurve, fsrs6Float32Step, type Fsrs6MemoryState } from '../../core/fsrs6-f32';
import { getRustCore } from '../../core/rust-core';

type Samples = import('@open-spaced-repetition/binding', { with: { 'resolution-mode': 'import' }}).FSRSItemsWithCardIds;
type Bin = { count: number; actual: number; predicted: number; weight: number };
const f = Math.fround;

function bucket(value: number, base: number, scale: number) {
  return value ? Math.round(scale * base ** Math.floor(Math.log(value) / Math.log(base))) : 0;
}

function accumulator() {
  let total = 0;
  let loss = 0;
  const bins = new Map<string, Bin>();
  return {
    add(key: string, probability: number, recalled: boolean, weight: number) {
      if (!(probability > 0 && probability < 1)) throw Error('Invalid FSRS prediction');
      const error = f(-Math.log(recalled ? probability : f(1 - probability)));
      loss = f(loss + f(error * weight));
      total = f(total + weight);
      const bin = bins.get(key) ?? { count: 0, actual: 0, predicted: 0, weight: 0 };
      bin.count++;
      bin.actual += Number(recalled);
      bin.predicted = f(bin.predicted + probability);
      bin.weight = f(bin.weight + weight);
      bins.set(key, bin);
    },
    result() {
      let squared = 0;
      for (const bin of bins.values()) {
        const diff = f(f(bin.predicted / bin.count) - f(bin.actual / bin.count));
        squared = f(squared + f(f(diff * diff) * bin.weight));
      }
      return { logLoss: f(loss / total), rmseBins: f(Math.sqrt(f(squared / total))) };
    },
  };
}

type History = { codes: number[]; states: [Fsrs6MemoryState | null, Fsrs6MemoryState | null] };

export function compareFsrs6(sample: Samples, current: number[], candidate: number[], shortTerm: boolean) {
  const { items, cardIds } = sample;
  if (!items.length || items.length !== cardIds.length) throw Error('Invalid FSRS samples');
  const core = getRustCore();
  if (core && current.length === 21 && candidate.length === 21) {
    try {
      const payload = {
        items: items.map(item => ({
          reviews: item.reviews.map(review => ({ rating: review.rating, deltaT: review.deltaT })),
        })),
        cardIds,
        currentWeights: current,
        candidateWeights: candidate,
        enableShortTerm: shortTerm,
      };
      return JSON.parse(core.fsrs6CompareJson(JSON.stringify(payload))) as {
        current: { logLoss: number; rmseBins: number };
        candidate: { logLoss: number; rmseBins: number };
      };
    } catch (error) {
      throw error instanceof Error ? error : Error('Invalid FSRS samples');
    }
  }
  const weights = [current, candidate];
  const scores = [accumulator(), accumulator()];
  const histories = new Map<number, History>();
  const length = Math.max(1, items.length - 1);
  for (let index = 0; index < items.length; index++) {
    const id = cardIds[index];
    const reviews = items[index].reviews;
    const last = reviews.length - 1;
    if (last < 1 || !Number.isSafeInteger(id)) throw Error('Invalid FSRS history');
    // 训练项按时间交错到达。仅在同卡完整前缀匹配时复用记忆状态。
    const history: History = histories.get(id) ?? { codes: [], states: [null, null] };
    let reusable = history.codes.length <= last;
    let days = 0,
      lapses = 0;
    for (let i = 0; i <= last; i++) {
      const { rating, deltaT } = reviews[i];
      if (
        !Number.isInteger(rating) ||
        rating < 1 ||
        rating > 4 ||
        !Number.isSafeInteger(deltaT) ||
        deltaT < 0 ||
        (i === 0 && deltaT !== 0) ||
        (i === last && deltaT === 0)
      )
        throw Error('Invalid FSRS review');
      if (deltaT > 0) {
        days++;
        if (i < last && rating === 1) lapses++;
      }
      if (i < history.codes.length && history.codes[i] !== deltaT * 4 + rating) reusable = false;
    }
    if (!reusable) {
      history.codes.length = 0;
      history.states = [null, null];
    }
    const target = reviews[last];
    const x = f(index / length);
    const weight = f(0.25 + f(0.75 * f(f(x * x) * x)));
    const key = [bucket(target.deltaT, 3.62, 248), bucket(days + 1, 1.89, 1.99), bucket(lapses, 1.73, 1.65)].join('/');
    for (let i = history.codes.length; i <= last; i++) {
      const { rating, deltaT } = reviews[i];
      for (let side = 0; side < 2; side++) {
        const state = history.states[side];
        if (i === last && state) {
          const p = fsrs6Float32ForgettingCurve(state.stability, deltaT, weights[side][20]);
          scores[side].add(key, p, rating > 1, weight);
        }
        history.states[side] = fsrs6Float32Step(weights[side], state, deltaT, rating as 1 | 2 | 3 | 4, shortTerm);
      }
      history.codes.push(deltaT * 4 + rating);
    }
    histories.set(id, history);
  }
  return { current: scores[0].result(), candidate: scores[1].result() };
}
