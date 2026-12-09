import { registerFeature, validateFeatures } from '../core/feature';
import { manifest as help } from './help';
import { manifest as backup } from './backup';
import { manifest as sync } from './sync';
import { manifest as memory } from './memory';
import { manifest as trash } from './trash';
import { manifest as reviewSettings } from './review-settings';
import { manifest as zoneTree } from './zone-tree';

/**
 * 分区装配入口：新增分区只在这里多一行 import + registerFeature。
 * 装配完立即校验依赖图，缺端口会打出明确的问题列表。
 */
export function registerFeatures(): string[] {
  registerFeature(help);
  registerFeature(backup);
  registerFeature(sync);
  registerFeature(memory);
  registerFeature(trash);
  registerFeature(reviewSettings);
  registerFeature(zoneTree);
  return validateFeatures();
}
