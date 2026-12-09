/**
 * 功能功能分区契约与注册表。
 *
 * 规则：功能分区之间不互相 import，只能依赖 core 的端口；这里只登记「谁提供什么、谁依赖什么」，
 * 启动时由 map 校验依赖是否都能被满足，缺一个就明确报错，而不是静默缺失。
 */
export type FeatureManifest = {
  id: string;

  title: string;

  publicExports?: readonly string[];

  provides: readonly string[];

  consumes?: readonly string[];

  emits?: readonly string[];

  listens?: readonly string[];
};

const features = new Map<string, FeatureManifest>();

export function registerFeature(manifest: FeatureManifest): void {
  if (features.has(manifest.id)) throw new Error(`功能分区重复注册：${manifest.id}`);
  features.set(manifest.id, manifest);
}

function listFeatures(): FeatureManifest[] {
  return [...features.values()].sort((left, right) => left.id.localeCompare(right.id));
}

export function validateFeatures(): string[] {
  const problems: string[] = [];
  const provided = new Map<string, string>();
  for (const zone of listFeatures()) {
    for (const port of zone.provides) {
      const owner = provided.get(port);
      if (owner) problems.push(`端口 ${port} 同时由 ${owner} 与 ${zone.id} 提供`);
      else provided.set(port, zone.id);
    }
  }
  for (const zone of listFeatures()) {
    for (const port of zone.consumes ?? []) {
      if (!provided.has(port)) problems.push(`功能分区 ${zone.id} 依赖的端口没有提供者：${port}`);
    }
  }
  return problems;
}
