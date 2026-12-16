import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 本机界面状态（和资料库无关）。
 * 存在 <data>/../state/ui-state.json，跟着这台机器走：换资料库、导入快照、同步都不会带走。
 * 目前用来记「关闭前聚焦的卡片」；窗口位置、侧栏宽度等以后也可以放这里。
 */
export class LocalUiState {
  private readonly file: string;
  private values: Map<string, unknown>;

  constructor(private readonly stateDir: string) {
    this.file = join(stateDir, 'ui-state.json');
    this.values = this.load();
  }

  private load(): Map<string, unknown> {
    try {
      const value = JSON.parse(readFileSync(this.file, 'utf8')) as unknown;
      return value && typeof value === 'object' && !Array.isArray(value) ? new Map(Object.entries(value)) : new Map();
    } catch {
      return new Map();
    }
  }

  get(key: string): unknown {
    return this.values.has(key) ? this.values.get(key) : null;
  }

  set(key: string, value: unknown): void {
    this.values.set(key, value);
    mkdirSync(this.stateDir, { recursive: true });
    const temporary = this.file + '.tmp';
    writeFileSync(temporary, JSON.stringify(Object.fromEntries(this.values), null, 2), 'utf8');
    renameSync(temporary, this.file);
  }
}
