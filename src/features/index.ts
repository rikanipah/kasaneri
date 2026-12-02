import { registerFeature, validateFeatures } from '../core/feature';
import { manifest as help } from './help';
import { manifest as backup } from './backup';
import { manifest as sync } from './sync';
import { manifest as memory } from './memory';

export function registerFeatures(): string[] {
  registerFeature(help);
  registerFeature(backup);
  registerFeature(sync);
  registerFeature(memory);
  return validateFeatures();
}
