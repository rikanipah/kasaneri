import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
  writeFileSync(join(destination, 'package.json'), JSON.stringify({ name, productName, version, main }, null, 2));
}
