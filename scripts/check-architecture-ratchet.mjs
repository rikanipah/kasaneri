// 架构棘轮守卫：锁定非存储层裸 SQL、any/宽泛字典、回调袋成员数与门面行数上限，只准降不准升。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sourceTokens } from './source-tokens.mjs';

const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.resolve(process.argv[2] || defaultRoot);
const src = path.join(root, 'src');

const packagesConfigPath = path.join(root, 'scripts', 'packages.mjs');
const config = await import(
  pathToFileURL(
    fs.existsSync(packagesConfigPath) ? packagesConfigPath : path.join(defaultRoot, 'scripts', 'packages.mjs'),
  ).href
);

const RAW_SQL_BUDGET = config.RAW_SQL_BUDGET ?? {};
const ANY_BUDGET = config.ANY_BUDGET ?? {};
const DOUBLE_CAST_BUDGET = config.DOUBLE_CAST_BUDGET ?? {};
const MAX_DEPS_FIELDS = config.MAX_DEPS_FIELDS ?? 6;
const MAX_SUBGROUP_FIELDS = config.MAX_SUBGROUP_FIELDS ?? 10;
const DEPS_WHITELIST = config.DEPS_WHITELIST ?? {};
const FACADE_MAX_LINES = config.FACADE_MAX_LINES ?? {};
const NEW_FILE_MAX_LINES = config.NEW_FILE_MAX_LINES ?? 500;
const LEGACY_LARGE_FILES = config.LEGACY_LARGE_FILES ?? {};

function summaryOf(text) {
  const lines = text.split(/\r?\n/);
  const collect = start => {
    const parts = [];
    for (let index = start; index < lines.length; index += 1) {
      const line = lines[index].trim();
      if (line === '' && parts.length === 0) continue;
      const single = line.match(/^\/\/\s?(.*)$/);
      const open = line.match(/^\/\*\*?\s*(.*?)\s*\*\/?$/);
      const star = line.match(/^\*\s?(.*)$/);
      if (!parts.length && (open || single)) {
        parts.push((open || single)[1]);
        if (open && line.includes('*/')) break;
        continue;
      }
      if (!parts.length) break;
      if (star) {
        parts.push(star[1]);
        continue;
      }
      if (single) {
        parts.push(single[1]);
        continue;
      }
      if (/^\*\/?$/.test(line)) break;
      break;
    }
    return parts.join(' ').replace(/\s+/g, ' ').trim();
  };
  let comment = collect(0);
  if (!comment) {
    let index = 0;
    while (index < lines.length && (lines[index].trim() === '' || /^\s*(import|export\s+type\s+\{)/.test(lines[index])))
      index += 1;
    comment = collect(index);
  }
  return comment;
}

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

function countDepsMembers(text, openBraceIndex) {
  let i = openBraceIndex;
  let depth = 1;
  let paren = 0;
  let members = 0;
  let inLine = false;
  while (i < text.length && depth > 0) {
    const ch = text[i];
    if (ch === '(') paren++;
    else if (ch === ')' && paren > 0) paren--;
    else if (ch === '{') depth++;
    else if (ch === '}') depth--;
    else if (depth === 1 && paren === 0 && (ch === ';' || ch === '\n')) {
      inLine = false;
    } else if (depth === 1 && paren === 0 && !inLine && !/\s/.test(ch)) {
      if (text.slice(i, i + 2) === '//') {
        while (i < text.length && text[i] !== '\n') i++;
        continue;
      }
      members++;
      inLine = true;
    }
    i++;
  }
  return members;
}

function findOversizedSubgroups(text, openBraceIndex) {
  const over = [];
  let i = openBraceIndex;
  let depth = 1;
  let paren = 0;
  let propName = '';
  while (i < text.length && depth > 0) {
    const ch = text[i];
    if (ch === '(') paren++;
    else if (ch === ')' && paren > 0) paren--;
    else if (ch === '{') {
      depth++;
      if (depth === 2 && paren === 0) {
        const members = countDepsMembers(text, i + 1);
        if (members > MAX_SUBGROUP_FIELDS) over.push({ prop: propName.replace(/[:?].*$/, '').trim(), members });
      }
    } else if (ch === '}') depth--;
    else if (depth === 1 && paren === 0) {
      if (ch === '\n' || ch === ';') propName = '';
      else propName += ch;
    }
    i++;
  }
  return over;
}

// 分级只用于说明审查要求，不替代文件硬上限或门面限额。
function reviewLevel(rel, lines) {
  if (Object.hasOwn(FACADE_MAX_LINES, rel)) return '门面或执行入口，按独立限额审查';
  if (rel === 'src/core/messages-en.ts') return '静态词表，核对增量与存量限额';
  if (rel === 'src/data/migrations/migrate-v40-perf.ts' || rel === 'src/data/migrations/migrate-v7-v39.ts')
    return '冻结迁移，核对兼容依据与存量限额';
  if (lines > 1200) return '默认拒绝，特殊实现须有工程证据和明确批准';
  if (lines > 800) return '专项架构评审，未经批准不得新增或扩张';
  if (lines > 500) return '说明职责、内部结构及不拆分理由';
  return '常规职责审查';
}

const problems = [];
for (const [key, limit] of [
  ['NEW_FILE_MAX_LINES', NEW_FILE_MAX_LINES],
  ...Object.entries(FACADE_MAX_LINES),
  ...Object.entries(LEGACY_LARGE_FILES),
]) {
  if (!Number.isSafeInteger(limit) || limit < 1) problems.push(`文件行数限额必须为正整数：${key}`);
}

for (const file of walkTs(src)) {
  const rel = path.relative(root, file).split(path.sep).join('/');
  const text = fs.readFileSync(file, 'utf8');

  if (!rel.startsWith('src/data/') && !/^src\/[^/]+\/store\//.test(rel)) {
    const sqlCount = text.match(/(\.query\(|\.prepare\(|\.db\.)/g)?.length ?? 0;
    const budget = RAW_SQL_BUDGET[rel] ?? 0;
    if (sqlCount > budget) {
      problems.push(`裸 SQL 超出棘轮上限：${rel} 实际 ${sqlCount} > 上限 ${budget}`);
    }
  }

  const tokens = sourceTokens(text, true);
  let anyCount = 0;
  let doubleCastCount = 0;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].text === 'any') anyCount++;
    if (
      tokens[i].text === 'Record' &&
      tokens[i + 1]?.text === '<' &&
      tokens[i + 2]?.text === 'string' &&
      tokens[i + 3]?.text === ',' &&
      tokens[i + 4]?.text === 'unknown' &&
      tokens[i + 5]?.text === '>'
    ) {
      anyCount++;
    }
    if (
      rel !== 'src/data/contracts/primitives.ts' &&
      tokens[i].text === '[' &&
      tokens[i + 2]?.text === ':' &&
      tokens[i + 3]?.text === 'string' &&
      tokens[i + 4]?.text === ']' &&
      tokens[i + 5]?.text === ':' &&
      tokens[i + 6]?.text === 'unknown'
    ) {
      anyCount++;
    }
    if (tokens[i].text === 'as' && tokens[i + 1]?.text === 'unknown' && tokens[i + 2]?.text === 'as') {
      doubleCastCount++;
    }
  }
  const anyBudget = ANY_BUDGET[rel] ?? 0;
  if (anyCount > anyBudget) {
    problems.push(`类型妥协(any/Record<string, unknown>)超出棘轮上限：${rel} 实际 ${anyCount} > 上限 ${anyBudget}`);
  }
  const doubleCastBudget = DOUBLE_CAST_BUDGET[rel] ?? 0;
  if (doubleCastCount > doubleCastBudget) {
    problems.push(`双重断言(as unknown as)超出棘轮上限：${rel} 实际 ${doubleCastCount} > 上限 ${doubleCastBudget}`);
  }

  for (const match of text.matchAll(/(?:interface|type)\s+(\w+(?:Deps|Context))\s*(?:=\s*)?\{/g)) {
    const name = match[1];
    const braceEnd = match.index + match[0].length;
    const members = countDepsMembers(text, braceEnd);
    const key = `${rel}#${name}`;
    const limit = DEPS_WHITELIST[key] ?? MAX_DEPS_FIELDS;
    if (members > limit) {
      problems.push(`回调袋成员数超标：${key} 实际 ${members} > 上限 ${limit}`);
    }
    for (const sub of findOversizedSubgroups(text, braceEnd)) {
      problems.push(`回调袋二层子组(${sub.prop})成员数超标：${key} 实际 ${sub.members} > 上限 ${MAX_SUBGROUP_FIELDS}`);
    }
  }

  const lineCount = text.split('\n').length;
  const maxFileLines = LEGACY_LARGE_FILES[rel] ?? NEW_FILE_MAX_LINES;
  if (lineCount > maxFileLines) {
    problems.push(
      `文件行数超出封顶上限：${rel} 实际 ${lineCount} > 上限 ${maxFileLines}（${reviewLevel(rel, lineCount)}）`,
    );
  }

  if (!summaryOf(text)) {
    problems.push(`缺少文件顶部职责注释：${rel}`);
  }
}

for (const [rel, maxLines] of Object.entries(FACADE_MAX_LINES)) {
  const full = path.join(root, rel);
  if (!fs.existsSync(full)) continue;
  const lines = fs.readFileSync(full, 'utf8').split('\n').length;
  if (lines > maxLines) {
    problems.push(`门面文件行数超标：${rel} 实际 ${lines} > 上限 ${maxLines}`);
  }
}

// 反作弊门禁 1：严禁在 tests/*.test.cjs 中使用 .skip / .todo / { skip: ... } 跳过测试
const testsDir = path.join(root, 'tests');
if (fs.existsSync(testsDir)) {
  for (const entry of fs.readdirSync(testsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.test.cjs')) continue;
    const rel = `tests/${entry.name}`;
    const tokens = sourceTokens(fs.readFileSync(path.join(testsDir, entry.name), 'utf8'), true);
    for (let i = 0; i < tokens.length; i++) {
      const dotSkip =
        tokens[i].text === '.' &&
        (tokens[i + 1]?.text === 'skip' || tokens[i + 1]?.text === 'todo') &&
        tokens[i + 2]?.text === '(';
      const optSkip =
        (tokens[i].text === '{' || tokens[i].text === ',') &&
        tokens[i + 1]?.text === 'skip' &&
        tokens[i + 2]?.text === ':';
      if (dotSkip || optSkip) {
        problems.push(`禁止跳过单测（反作弊门禁）：${rel} 发现 skip/todo`);
        break;
      }
    }
  }
}

// 反作弊门禁 2：当 HEAD 已收录 scripts/packages.mjs 时，禁止未授权上调任何棘轮配额或阈值
if (root === defaultRoot && process.env.KASANERI_ALLOW_RATCHET_RAISE !== '1') {
  const { spawnSync } = await import('node:child_process');
  const prior = process.env.KASANERI_RATCHET_BASE;
  const ref = prior && !/^0+$/.test(prior) ? prior : 'HEAD';
  if (ref !== 'HEAD' && !/^[0-9a-f]{40}$/.test(ref)) throw Error('架构比较基线必须是完整提交哈希');
  const headPkg = spawnSync('git', ['show', ref + ':scripts/packages.mjs'], { cwd: root, encoding: 'utf8' });
  if (ref !== 'HEAD' && headPkg.status !== 0) throw Error('无法读取架构比较基线：' + ref);
  if (headPkg.status === 0 && headPkg.stdout) {
    const tmpBase = path.join((await import('node:os')).tmpdir(), `kn-ratchet-head-${process.pid}-${Date.now()}.mjs`);
    try {
      fs.writeFileSync(tmpBase, headPkg.stdout, 'utf8');
      const base = await import(pathToFileURL(tmpBase).href);
      for (const scalar of ['MAX_DEPS_FIELDS', 'MAX_SUBGROUP_FIELDS', 'NEW_FILE_MAX_LINES']) {
        if (typeof base[scalar] === 'number' && config[scalar] > base[scalar]) {
          problems.push(`禁止上调棘轮全局阈值（反作弊门禁）：${scalar} 从 ${base[scalar]} 被调大到 ${config[scalar]}`);
        }
      }
      for (const table of [
        'RAW_SQL_BUDGET',
        'ANY_BUDGET',
        'DOUBLE_CAST_BUDGET',
        'DEPS_WHITELIST',
        'FACADE_MAX_LINES',
        'LEGACY_LARGE_FILES',
      ]) {
        const oldMap = base[table] ?? {};
        const newMap = config[table] ?? {};
        if (table === 'FACADE_MAX_LINES') {
          for (const rel of Object.keys(oldMap)) {
            if (!Object.hasOwn(newMap, rel) && fs.existsSync(path.join(root, rel)))
              problems.push(`禁止移除现存门面文件行数限额：${rel} 原上限 ${oldMap[rel]}`);
          }
        }
        for (const [k, v] of Object.entries(newMap)) {
          const prev = oldMap[k] ?? 0;
          if (v > prev) {
            problems.push(`禁止上调或新增棘轮豁免（反作弊门禁）：${table}['${k}'] 从 ${prev} 被调大到 ${v}`);
          }
        }
      }
    } finally {
      fs.rmSync(tmpBase, { force: true });
    }
  }
}

if (problems.length) {
  console.error('架构棘轮检查未通过\n' + problems.join('\n'));
  process.exit(1);
}
console.log('架构棘轮检查通过');
