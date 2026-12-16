// 分层边界检查：防止越界 import 破坏目录分层。
//
// 静态路径包含运行时、类型与副作用导入，避免从类型或动态加载绕过分层。
import { sourceSpecifiers } from './source-tokens.mjs';
// 边界表在 scripts/boundaries.mjs（唯一来源，code-map 也用同一份）。
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALLOWED, SKIP, EXCEPTIONS } from './boundaries.mjs';

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const root = resolve(process.argv[2] || defaultRoot);
const src = join(root, 'src');

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

const key = file => relative(root, file).split(sep).join('/');
const layerOf = file => relative(src, file).split(sep)[0];

function resolveTarget(fromFile, specifier) {
  if (!specifier.startsWith('.')) return null;
  const base = resolve(dirname(fromFile), specifier.replace(/\.js$/, '.ts'));
  const hit = [base, base + '.ts', join(base, 'index.ts')].find(candidate => existsSync(candidate));
  return hit ? { path: hit, layer: hit.startsWith(src + sep) ? layerOf(hit) : null } : { missing: true, path: base };
}

const violations = [];
let files = 0;
let edges = 0;
for (const file of walk(src)) {
  const layer = layerOf(file);
  if (SKIP.has(layer)) continue;
  files++;
  // 注意：app 层在表里是 null（不限制），不能用 `??` 兜底——null ?? x 会取到 x
  const allowed = Object.hasOwn(ALLOWED, layer) ? ALLOWED[layer] : new Set([layer, 'core']);
  for (const specifier of sourceSpecifiers(readFileSync(file, 'utf8'))) {
    const target = resolveTarget(file, specifier);
    if (!target) continue;
    edges++;
    if (target.missing) {
      violations.push(`${key(file)} → ${specifier}：文件不存在（搬动后忘了改路径？）`);
      continue;
    }
    if (!target.layer || target.layer === layer) continue; // 同层随便引
    if (allowed === null) continue; // app 层不限制
    if (!allowed.has(target.layer)) {
      violations.push(`${key(file)} → ${specifier}：${layer} 不许依赖 ${target.layer}`);
      continue;
    }
    // 有例外规则约束的跨层边，必须命中某个登记过的例外文件
    const guarded = EXCEPTIONS.some(rule => rule.from === layer && rule.to === target.layer);
    if (!guarded) continue;
    const hit = EXCEPTIONS.find(
      rule =>
        rule.from === layer &&
        rule.to === target.layer &&
        rule.match.test(key(file)) &&
        (!rule.target || rule.target.test(key(target.path))),
    );
    if (!hit) violations.push(`${key(file)} → ${specifier}：${layer} → ${target.layer} 只允许登记过的例外文件`);
  }
}

if (violations.length) {
  console.error('分层边界检查未通过（越界依赖会让代码越搬越难）：');
  for (const line of [...new Set(violations)]) console.error('  · ' + line);
  process.exit(1);
}
console.log(`分层边界检查通过：${files} 个文件、${edges} 条相对 import，跨层例外 ${EXCEPTIONS.length} 条`);
