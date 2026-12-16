/** 定长水塘抽样中位数累计器：限制统计计算堆内存上限。 */

const MEDIAN_SAMPLE_LIMIT = 200_000;

export class MedianSink {
  private slots = new Float64Array(MEDIAN_SAMPLE_LIMIT);
  private filled = 0;
  private seen = 0;

  add(value: number): void {
    if (!Number.isFinite(value)) return;
    this.seen++;
    if (this.filled < MEDIAN_SAMPLE_LIMIT) {
      this.slots[this.filled++] = value;
      return;
    }
    const at = Math.floor(Math.random() * this.seen);
    if (at < MEDIAN_SAMPLE_LIMIT) this.slots[at] = value;
  }

  get total(): number {
    return this.seen;
  }

  get sampled(): boolean {
    return this.seen > this.filled;
  }

  median(): number | null {
    if (!this.filled) return null;
    const values = this.slots.subarray(0, this.filled);
    values.sort();
    const mid = Math.floor(values.length / 2);
    return values.length % 2 === 0 ? (values[mid - 1]! + values[mid]!) / 2 : values[mid]!;
  }
}
