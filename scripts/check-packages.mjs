// 子包封装守卫：登记在 SUBPACKAGES 中的目录只允许通过 index.ts 对外暴露，且同域子包须遵守 DAG 白名单。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sourceSpecifiers } from './source-tokens.mjs';

const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.resolve(process.argv[2] || defaultRoot);
const src = path.join(root, 'src');

const packagesConfigPath = path.join(root, 'scripts', 'packages.mjs');
const { SUBPACKAGES } = await import(
  pathToFileURL(
    fs.existsSync(packagesConfigPath) ? packagesConfigPath : path.join(defaultRoot, 'scripts', 'packages.mjs'),
  ).href
);

const packageKeys = Object.keys(SUBPACKAGES).sort((a, b) => b.length - a.length);
const problems = [];

function walkTs(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'vendor' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...walkTs(full));
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) results.push(full);
  }
  return results;
}

function packageOf(file) {
  const rel = path.relative(src, file).split(path.sep).join('/');
  for (const pkg of packageKeys) {
    if (rel === pkg || rel.startsWith(pkg + '/')) return pkg;
  }
  return null;
}

for (const pkg of packageKeys) {
  const entry = path.join(src, pkg, 'index.ts');
  if (!fs.existsSync(entry)) problems.push(`子包 ${pkg} 缺少 index.ts`);
}

// 检查允许的依赖方向本身，避免双方互相授权后绕过逐边检查。
const visiting = new Set();
const visited = new Set();
function verifySiblings(pkg) {
  if (visited.has(pkg)) return;
  if (visiting.has(pkg)) {
    const chain = [...visiting];
    problems.push('同域子包循环依赖：' + [...chain.slice(chain.indexOf(pkg)), pkg].join(' → '));
    return;
  }
  visiting.add(pkg);
  for (const other of SUBPACKAGES[pkg].allowedSiblings ?? []) {
    if (!Object.hasOwn(SUBPACKAGES, other)) problems.push(pkg + ' 引用了未登记的子包 ' + other);
    else if (other.split('/')[0] !== pkg.split('/')[0]) problems.push(pkg + ' 不得在同域清单中授权跨域子包 ' + other);
    else verifySiblings(other);
  }
  visiting.delete(pkg);
  visited.add(pkg);
}
for (const pkg of packageKeys) verifySiblings(pkg);

for (const file of walkTs(src)) {
  const relFrom = path.relative(root, file).split(path.sep).join('/');
  for (const specifier of sourceSpecifiers(fs.readFileSync(file, 'utf8'))) {
    if (typeof specifier !== 'string' || !specifier.startsWith('.')) continue;
    const base = path.resolve(path.dirname(file), specifier.replace(/\.js$/, '.ts'));
    const target = [base, base + '.ts', path.join(base, 'index.ts')].find(
      candidate => fs.existsSync(candidate) && fs.statSync(candidate).isFile(),
    );
    if (!target || !target.startsWith(src + path.sep)) continue;

    const fromPkg = packageOf(file);
    const toPkg = packageOf(target);
    if (toPkg && fromPkg !== toPkg) {
      const entryFile = path.join(src, toPkg, 'index.ts');
      const relTarget = path.relative(root, target).split(path.sep).join('/');
      if (target !== entryFile) {
        problems.push(`${relFrom} 绕过子包 ${toPkg}/index.ts 直接引用内部零件 ${relTarget}`);
      }
      if (fromPkg && fromPkg.split('/')[0] === toPkg.split('/')[0]) {
        const allowed = SUBPACKAGES[fromPkg]?.allowedSiblings ?? [];
        if (!allowed.includes(toPkg)) {
          problems.push(`同域子包越权或循环依赖：${fromPkg} → ${toPkg}（${relFrom}）`);
        }
      }
    }
  }
}

if (problems.length) {
  console.error('子包封装检查未通过\n' + problems.join('\n'));
  process.exit(1);
}
console.log(`子包封装检查通过：已登记 ${packageKeys.length} 个子包`);
