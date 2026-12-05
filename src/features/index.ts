import { registerFeature, validateFeatures } from '../core/feature';
import { manifest as help } from './help';
import { manifest as backup } from './backup';
import { manifest as sync } from './sync';
import { manifest as memory } from './memory';
import { manifest as trash } from './trash';
import { manifest as reviewSettings } from './review-settings';
import { manifest as zoneTree } from './zone-tree';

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
