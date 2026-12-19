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

// 用独立的只读 TS 项目解析候选文件及其导入，不加载用户配置或生成构建产物。
const dependencyFiles = new Map();
async function checkDependencyGroups() {
  if (!dependencyFiles.size) return;
  const { API } = await import('typescript/unstable/sync');
  const { SyntaxKind: K } = await import('typescript/unstable/ast');
  const configFile = path.join(root, 'ratchet.virtual.json');
  const project = JSON.stringify({
    files: [...dependencyFiles.keys()],
    compilerOptions: { module: 'Node16', target: 'ES2022', strict: true, types: [], noEmit: true },
  });
  const api = new API({ fs: { readFile: name => (path.resolve(name) === configFile ? project : undefined) } });
  try {
    const snapshot = api.updateSnapshot({ openProjects: [configFile] });
    const { program, checker } = snapshot.getProjects()[0];
    for (const [file, rel] of dependencyFiles) {
      const source = program.getSourceFile(file);
      if (!source) throw Error('无法解析依赖声明：' + rel);
      inspectGroups(source, rel, K, checker);
    }
    snapshot.dispose();
  } finally {
    api.close();
  }
}

// 按实际可见的接口展开跨文件引用。只数本项目公开成员，排除标准库、DOM、第三方和私有实现。
function resolvedGroups(checker, name, K, key) {
  const groups = new Map();
  const variants = type => {
    if (!type) return [];
    if (type.isUnionType()) return type.getTypes().flatMap(variants);
    return type.isObjectType() || type.isIntersectionType() ? [type] : [];
  };
  // 映射类型重命名生成的可访问键可能没有独立声明。不能因为缺失声明丢掉整组能力。
  const isPublic = symbol =>
    (!symbol.declarations.length && !symbol.name.startsWith('__@') && !symbol.name.startsWith('#')) ||
    symbol.declarations.some(handle => {
      const rel = path.relative(src, handle.path);
      if (
        path.isAbsolute(rel) ||
        rel.startsWith('..') ||
        rel.split(path.sep).some(part => ['vendor', 'node_modules'].includes(part))
      )
        return false;
      const node = handle.resolve();
      return (
        node &&
        node.name?.kind !== K.PrivateIdentifier &&
        !node.modifiers?.some(mod => mod.kind === K.PrivateKeyword || mod.kind === K.ProtectedKeyword)
      );
    });
  const properties = type => checker.getPropertiesOfType(type).filter(isPublic);
  const record = (key, count) => groups.set(key, Math.max(count, groups.get(key) ?? 0));
  const warnings = new Set();
  const mutators = /^(erase|delete|write|insert|update|remove|save|setSetting|drop|exec|reset|clear|commit)$/;
  for (const type of variants(checker.getTypeAtLocation(name))) {
    const siblings = [];
    const fields = properties(type);
    record('', fields.length);
    if (!fields.length) continue;
    const values = checker.getTypeOfSymbol(fields);
    for (const [index, field] of fields.entries()) {
      for (const nested of variants(values[index])) {
        const members = properties(nested);
        if (!members.length) continue;
        if (members.length <= MAX_SUBGROUP_FIELDS) {
          const signatures = checker.getTypeOfSymbol(members);
          const methods = members.filter((_, i) =>
            variants(signatures[i]).some(v => checker.getSignaturesOfType(v, 0).length),
          );
          if (!methods.length) continue;
          const readonly = field.declarations.some(d => {
            const node = d.resolve();
            return (
              node?.modifiers?.some(m => m.kind === K.ReadonlyKeyword) || node?.type?.typeName?.text === 'Readonly'
            );
          });
          const writes = methods.map(m => m.name).filter(n => mutators.test(n));
          if (readonly && writes.length)
            warnings.add(`${key}.${field.name} 只读引用仍含写方法 ${writes.join('、')}，核对授权范围`);
          // 同一分支中两个小组的方法高度重叠时提示复核，不合并互斥分支，也不据此判定违规。
          const names = new Set(methods.map(m => m.name));
          for (const other of siblings) {
            if (field.name === other.name || names.size + other.names.size <= MAX_SUBGROUP_FIELDS) continue;
            const overlap = [...names].filter(n => other.names.has(n)).length;
            if (overlap * 2 >= Math.max(names.size, other.names.size))
              warnings.add(`${key} 子组 ${other.name} / ${field.name} 共享 ${overlap} 个方法，核对分组职责`);
          }
          siblings.push({ name: field.name, names });
          continue;
        }
        // 纯数据快照不按跨文件回调组告警；方法、可调用属性或 setter 才构成此处的审查信号。
        const callable =
          members.some(item =>
            item.declarations.some(d => [K.MethodDeclaration, K.MethodSignature, K.SetAccessor].includes(d.kind)),
          ) ||
          checker
            .getTypeOfSymbol(members)
            .some(value => variants(value).some(v => checker.getSignaturesOfType(v, 0).length));
        if (callable) record(field.name, members.length);
      }
    }
  }
  for (const message of warnings) console.warn(`依赖权限待审查：${message}`);
  return groups;
}

function inspectGroups(source, rel, K, checker) {
  // 同一作用域的接口、别名和交叉类型按实际成员展开，Readonly 仍保留方法调用能力。
  function inspectScope(scope, outer) {
    const declarations = new Map();
    for (const node of scope.statements) {
      if (![K.InterfaceDeclaration, K.TypeAliasDeclaration].includes(node.kind)) continue;
      const name = node.name.text;
      if (!declarations.has(name)) declarations.set(name, []);
      declarations.get(name).push(node);
    }
    const local = new Map([...outer, ...declarations]);
    const unique = fields => {
      const result = new Map();
      for (const field of fields) {
        const key = field.name?.text ?? field;
        if (!result.has(key) || field.kind === K.SetAccessor) result.set(key, field);
      }
      return [...result.values()];
    };
    // 同一分支内按名称合并成员，联合分支分开检查，避免较短分支藏有宽接口。
    const combine = sets =>
      sets.reduce((prior, next) => prior.flatMap(left => next.map(right => unique([...left, ...right]))), [[]]);
    function branches(node, seen = new Set(), inline = false) {
      if (!node || seen.has(node)) return [[]];
      const next = new Set(seen).add(node);
      const expand = part => branches(part, next, inline);
      if (Array.isArray(node)) return combine(node.map(expand));
      switch (node.kind) {
        case K.TypeLiteral:
          return [unique(node.members)];
        case K.InterfaceDeclaration:
          return combine([
            [unique(node.members)],
            ...(node.heritageClauses ?? []).flatMap(clause =>
              clause.types.map(base => expand(local.get(base.expression.text))),
            ),
          ]);
        case K.TypeAliasDeclaration:
        case K.ParenthesizedType:
          return expand(node.type);
        case K.IntersectionType:
          return inline ? node.types.flatMap(expand) : combine(node.types.map(expand));
        case K.UnionType:
          return node.types.flatMap(expand);
        case K.TypeReference: {
          const name = node.typeName.text;
          const [base, keys] = node.typeArguments ?? [];
          if ((name === 'Pick' || name === 'Omit') && keys) {
            const selected = keys.kind === K.UnionType ? keys.types : [keys];
            if (!selected.every(key => key.kind === K.LiteralType && key.literal.text !== undefined)) return [[]];
            const names = new Set(selected.map(key => key.literal.text));
            return expand(base).map(fields => {
              if (name === 'Omit') return fields.filter(field => !names.has(field.name?.text));
              const picked = fields.filter(field => names.has(field.name?.text));
              if (inline) return picked;
              // 外部基类型不可见时仍可统计显式选出的键。
              return [...names].map(text => picked.find(field => field.name?.text === text) ?? { name: { text } });
            });
          }
          if (name === 'Readonly') {
            // Readonly<T> 去掉 setter 写权限，readonly ref: T 仅禁止替换引用。
            return expand(base).map(fields =>
              fields.map(field => (field.kind === K.SetAccessor ? { name: field.name } : field)),
            );
          }
          if (name === 'Partial' || name === 'Required') return expand(base);
          return inline ? [[]] : expand(local.get(name));
        }
        default:
          return [[]];
      }
    }
    const largest = groups => Math.max(0, ...groups.map(group => group.length));
    for (const [name, nodes] of declarations) {
      if (!/(Deps|Context)$/.test(name)) continue;
      const key = `${rel}#${name}`;
      const limit = DEPS_WHITELIST[key] ?? MAX_DEPS_FIELDS;
      const variants = branches(nodes);
      // 原有直接声明仍受硬上限约束；引用和组合扩展的权限单独列出。
      const direct = Math.max(
        ...nodes.map(node => {
          if (node.kind === K.InterfaceDeclaration) return node.members.length;
          const type = node.type;
          const literals = type.kind === K.UnionType ? type.types : [type.types?.[0] ?? type];
          return Math.max(...literals.map(item => (item.kind === K.TypeLiteral ? item.members.length : 0)));
        }),
      );
      const resolved = resolvedGroups(checker, nodes[0].name, K, key);
      const total = Math.max(largest(variants), resolved.get('') ?? 0);
      resolved.delete('');
      if (direct > limit) problems.push(`回调袋成员数超标：${key} 实际 ${direct} > 上限 ${limit}`);
      else if (total > limit)
        console.warn(`依赖权限待审查：${key} 展开后 ${total} 项 > ${limit}，核对职责和依赖必要性`);
      for (const member of new Set(variants.flat())) {
        const type = member.type;
        if (!type) continue;
        const group = `${key}.${member.name?.text ?? '?'}`;
        const inner = type.kind === K.FunctionType ? type.type : type;
        const nested = branches(inner);
        if (member.modifiers?.some(mod => mod.kind === K.ReadonlyKeyword)) {
          for (const field of new Set(nested.flat())) {
            if (field.kind === K.SetAccessor)
              console.warn(`依赖权限待审查：${group} 只读引用仍可通过 setter 写入 ${field.name.text}`);
          }
        }
        const prop = member.name?.text ?? '?';
        const count = Math.max(largest(nested), resolved.get(prop) ?? 0);
        const inline = largest(branches(inner, new Set(), true));
        if (inline > MAX_SUBGROUP_FIELDS) {
          problems.push(`回调袋二层子组成员数超标：${group} 实际 ${inline} > 上限 ${MAX_SUBGROUP_FIELDS}`);
          resolved.delete(prop);
        } else if (count > MAX_SUBGROUP_FIELDS) resolved.set(prop, count);
      }
      for (const [prop, count] of resolved)
        console.warn(`依赖权限待审查：${key}.${prop} 展开后 ${count} 项 > ${MAX_SUBGROUP_FIELDS}，核对分组及写权限`);
    }
    function visit(child) {
      if (child.kind === K.Block || child.kind === K.ModuleBlock) inspectScope(child, local);
      else child.forEachChild(visit);
    }
    scope.forEachChild(visit);
  }
  inspectScope(source, new Map());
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

  if (/(Deps|Context)\b/.test(text)) dependencyFiles.set(file, rel);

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

await checkDependencyGroups();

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
