import type { QueryParams } from '../repositories/base/BaseRepository';

export const UNSUPPORTED_FILE_CACHE = 'This runtime lacks the APIs required for the desktop file cache.';

/**
 * `clone` routes a statement to a planning clone opened by `cloneOpen`
 * instead of the live cache; `cloneClose` discards that clone.
 */
export type DesktopCacheRequest =
  | { op: 'open'; wasm: ArrayBuffer; key: string }
  | { op: 'exec' | 'query' | 'queryOne' | 'run'; sql: string; params?: QueryParams; clone?: number }
  | { op: 'cloneOpen' }
  | { op: 'cloneClose'; clone: number }
  | { op: 'size' | 'close' };

export interface OpenedDesktopCache {
  size: number;
  needsRebuild: boolean;
}
