/** 容器移动时由仓库返回，撤销时原样传回。 */
export type ZoneNameUndo = { beforeTitle: string; afterTitle: string };

export function isZoneNameUndo(value: unknown): value is ZoneNameUndo {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === 2 &&
    'beforeTitle' in value &&
    typeof value.beforeTitle === 'string' &&
    value.beforeTitle.trim().length > 0 &&
    'afterTitle' in value &&
    typeof value.afterTitle === 'string' &&
    value.afterTitle.trim().length > 0 &&
    value.beforeTitle !== value.afterTitle
  );
}
