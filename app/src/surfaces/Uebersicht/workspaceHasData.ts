// The surface's entry point re-exports the tile type; a type-only import, erased at build.
import type { DashboardTileView } from './index';

/**
 * Does the workspace already carry real data? True as soon as any rendered (`ok`) tile shows a non-zero figure, in
 * either the money form (`valueRappen`) or the ratio form (`valueBp`). A degraded tile (`ok:false`, an unconfigured
 * module) and a zero-valued tile both read as "still empty", the fresh state the demo door of the header is for.
 * (Kept from the retired setup card, 02.12.2026.)
 */
export function workspaceHasData(tiles: readonly DashboardTileView[]): boolean {
  return tiles.some(
    (tile) =>
      tile.ok &&
      ((typeof tile.valueRappen === 'number' && tile.valueRappen !== 0) ||
        (typeof tile.valueBp === 'number' && tile.valueBp !== 0)),
  );
}
