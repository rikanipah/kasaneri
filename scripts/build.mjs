import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { copyTree } from './copy-tree.mjs';

mkdirSync('dist', { recursive: true });
const builtins = new Set([...builtinModules, ...builtinModules.map(name => 'node:' + name)]);

function resolveLocal(specifier, importer) {
  const candidate = resolve(dirname(importer), specifier);
  for (const path of [
    candidate,
    candidate.replace(/\.js$/, '.ts'),
    candidate + '.ts',
    candidate + '.js',
    join(candidate, 'index.ts'),
    join(candidate, 'index.js'),
  ]) {
    if (statSync(path, { throwIfNoEntry: false })?.isFile()) return path;
  }
  throw Error('Cannot resolve ' + specifier + ' from ' + importer);
}

function resolvePackage(specifier, importer) {
  try {
    const resolved = import.meta.resolve(specifier, pathToFileURL(importer).href);
    if (resolved.startsWith('file:')) {
      const file = fileURLToPath(resolved);
      if (statSync(file, { throwIfNoEntry: false })?.isFile()) return realpathSync(file);
    }
  } catch {}
  return realpathSync(createRequire(importer).resolve(specifier));
}

export async function bundle(entry, output, platform) {
  const input = resolve(entry);
  const project = process.cwd();
  const dependencies = realpathSync(resolve('node_modules'));
  const files = new Map();
  function inside(root, path) {
    const fromRoot = relative(root, path);
    if (!isAbsolute(fromRoot) && fromRoot !== '..' && !fromRoot.startsWith('..' + sep))
      return fromRoot.split(sep).join('/');
  }
  function modulePath(path) {
    const dependency = inside(dependencies, path);
    if (dependency) return 'node_modules/' + dependency;
    const local = inside(project, path);
    if (local) return local;
    throw Error('Cannot bundle a file outside the project or installed dependencies');
  }
  const result = await build({
    stdin: { contents: readFileSync(input, 'utf8'), sourcefile: modulePath(input), loader: 'ts' },
    platform,
    format: platform === 'browser' ? 'iife' : 'cjs',
    bundle: true,
    treeShaking: true,
    minifySyntax: true,
    write: false,
    target: platform === 'browser' ? 'chrome130' : 'node22',
    legalComments: 'eof',
    plugins: [
      {
        name: 'host-file-access',
        setup(builder) {
          builder.onResolve({ filter: /.*/ }, args => {
            if (
              builtins.has(args.path) ||
              args.path === 'electron' ||
              args.path === 'sharp' ||
              args.path === 'node:sqlite'
            ) {
              return { path: args.path, external: true };
            }
            const parent = files.get(args.importer) || input;
            const path = args.path.startsWith('.')
              ? resolveLocal(args.path, parent)
              : resolvePackage(args.path, parent);
            const name = modulePath(path);
            files.set(name, path);
            return { path: name, namespace: 'host' };
          });
          builder.onLoad({ filter: /.*/, namespace: 'host' }, args => {
            const path = files.get(args.path);
            const extension = extname(path);
            const loader =
              extension === '.json' ? 'json' : extension === '.ts' ? 'ts' : extension === '.md' ? 'text' : 'js';
            return { contents: readFileSync(path, 'utf8'), loader };
          });
        },
      },
    ],
  });
  writeFileSync(output, result.outputFiles[0].contents);
}

await Promise.all([
  bundle('src/worker/worker.ts', 'dist/worker.cjs', 'node'),
  bundle('src/app/main.ts', 'dist/main.cjs', 'node'),
  bundle('src/app/preload.ts', 'dist/preload.cjs', 'node'),
  bundle('src/app/onboarding-preload.ts', 'dist/onboarding-preload.cjs', 'node'),
  bundle('src/app/sync-preload.ts', 'dist/sync-preload.cjs', 'node'),
  bundle('src/app/sync-renderer.ts', 'dist/sync.js', 'browser'),
  bundle('src/ui/app.ts', 'dist/renderer.js', 'browser'),
  ...(statSync('tests/storage-api.ts', { throwIfNoEntry: false })?.isFile()
    ? [bundle('tests/storage-api.ts', 'dist/storage-test.cjs', 'node')]
    : []),
]);

copyTree('src/ui/index.html', 'dist/index.html');
copyTree('src/ui/sync.html', 'dist/sync.html');
copyTree('src/ui/onboarding.html', 'dist/onboarding.html');
function bundleCss(entry, output) {
  const dir = dirname(resolve(entry));
  const raw = readFileSync(entry, 'utf8');
  const merged = raw.replace(/^@import\s+['"](\.[^'"]+)['"]\s*;\s*$/gm, (_m, rel) =>
    readFileSync(resolve(dir, rel), 'utf8'),
  );
  writeFileSync(output, merged);
}
bundleCss('src/ui/styles.css', 'dist/styles.css');
copyTree('src/ui/fonts', 'dist/fonts');
mkdirSync('dist/katex', { recursive: true });
copyTree('node_modules/katex/dist/katex.min.css', 'dist/katex/katex.min.css');
copyTree('node_modules/katex/dist/fonts', 'dist/katex/fonts');
mkdirSync('dist/xterm', { recursive: true });
copyTree('node_modules/@xterm/xterm/css/xterm.css', 'dist/xterm/xterm.css');
if (statSync('assets/icon.png', { throwIfNoEntry: false })?.isFile()) copyTree('assets/icon.png', 'dist/icon.png');
if (statSync('assets/icon.ico', { throwIfNoEntry: false })?.isFile()) copyTree('assets/icon.ico', 'dist/icon.ico');
console.log('Built desktop main, database worker, preload and editor.');
