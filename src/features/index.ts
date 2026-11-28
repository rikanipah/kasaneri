import { registerFeature, validateFeatures } from '../core/feature';
import { manifest as help } from './help';
import { manifest as backup } from './backup';
import { manifest as sync } from './sync';

export function registerFeatures(): string[] {
  registerFeature(help);
  registerFeature(backup);
  registerFeature(sync);
  return validateFeatures();
}
