import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { copyTree } from './copy-tree.mjs';

export const { name, productName, version, main } = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
);

const applicationFiles = [
  'main.cjs',
  'preload.cjs',
  'onboarding-preload.cjs',
  'worker.cjs',
  'renderer.js',
  'index.html',
  'onboarding.html',
  'sync.html',
  'sync-preload.cjs',
  'sync.js',
  'styles.css',
  'fonts',
  'katex',
  'xterm',
];

export function copyApplication(destination) {
  const dist = join(destination, 'dist');
  mkdirSync(dist, { recursive: true });
  for (const file of applicationFiles) copyTree(join('dist', file), join(dist, file));
  if (existsSync('native')) copyTree('native', join(destination, 'native'));
  // 交叉打包时 native/ 通常只有宿主平台模块；目标平台缺失会在 publish/package 阶段硬拦截。
  writeFileSync(join(destination, 'package.json'), JSON.stringify({ name, productName, version, main }, null, 2));
}
