// 仅计算单测实际加载的构建包中 V8 记录的函数，跨测试进程按源码区间去重。
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const dist = resolve('dist');
const bundles = new Map(
  readdirSync(dist)
    .filter(file => file.endsWith('.cjs'))
    .map(file => [pathToFileURL(join(dist, file)).href, file]),
);
const folder = mkdtempSync(join(tmpdir(), 'kasaneri-coverage-'));
try {
  const selected = process.argv.slice(2);
  const run = spawnSync(
    process.execPath,
    ['--unhandled-rejections=strict', '--test', ...(selected.length ? selected : ['tests/*.test.cjs'])],
    {
      stdio: 'inherit',
      env: { ...process.env, NODE_V8_COVERAGE: folder },
    },
  );
  if (run.error) throw run.error;
  process.exitCode = run.status ?? 1;
  const results = new Map();
  for (const report of readdirSync(folder)) {
    if (!report.endsWith('.json')) continue;
    for (const script of JSON.parse(readFileSync(join(folder, report), 'utf8')).result) {
      const file = bundles.get(script.url);
      if (!file) continue;
      if (!results.has(file)) results.set(file, new Map());
      const hits = results.get(file);
      for (const fn of script.functions) {
        const [range] = fn.ranges;
        if (range.startOffset === 0 && !fn.functionName) continue;
        const key = range.startOffset + '-' + range.endOffset;
        hits.set(key, hits.get(key) || range.count > 0);
      }
    }
  }
  if (![...results.values()].some(hits => hits.size))
    throw Error('没有收集到构建包函数覆盖率。请先构建并选择加载构建包的测试。');
  for (const file of bundles.values()) {
    const hits = results.get(file);
    if (!hits?.size) {
      console.log(file, '未采集');
      continue;
    }
    const covered = [...hits.values()].filter(Boolean).length;
    console.log(file, 'V8 函数覆盖率', covered + '/' + hits.size, ((covered * 100) / hits.size).toFixed(2) + '%');
  }
} finally {
  rmSync(folder, { recursive: true, force: true });
}
