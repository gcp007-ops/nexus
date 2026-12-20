jest.mock('@dao-xyz/sqlite3-vec/wasm', () => jest.fn(), { virtual: true });

import { PlanningCloneRegistry } from '../../src/database/storage/PlanningCloneRegistry';
import { SQLiteCacheManager } from '../../src/database/storage/SQLiteCacheManager';
import type { SQLiteDatabaseHandle, SQLiteWasmModule } from '../../src/database/storage/SQLiteWasmBridge';

function fakeBridge() {
  const image = new Uint8Array([1, 2, 3]).buffer;
  const made: Array<{ name: string; data: Uint8Array }> = [];
  return {
    made,
    exportDatabase: jest.fn(() => image),
    deserializeDatabase: jest.fn((_module: SQLiteWasmModule, data: Uint8Array) => {
      const handle = { name: 'clone' + made.length, data } as unknown as SQLiteDatabaseHandle & { name: string; data: Uint8Array };
      made.push(handle);
      return handle;
    }),
    close: jest.fn(),
    query: jest.fn(() => [])
  };
}

describe('PlanningCloneRegistry (desktop worker side)', () => {
  it('copies the live handle into an addressable clone and frees it on close', () => {
    const bridge = fakeBridge();
    const registry = new PlanningCloneRegistry(bridge as never);
    const module = {} as SQLiteWasmModule;
    const live = { name: 'live' } as unknown as SQLiteDatabaseHandle;

    const id = registry.open(module, live);
    expect(bridge.exportDatabase).toHaveBeenCalledWith(module, live);
    expect(Array.from(bridge.made[0].data)).toEqual([1, 2, 3]);
    expect(registry.get(id)).toBe(bridge.made[0]);

    registry.close(id);
    expect(bridge.close).toHaveBeenCalledWith(bridge.made[0]);
    expect(() => registry.get(id)).toThrow('Planning clone is closed');
    expect(bridge.close).not.toHaveBeenCalledWith(live);
  });

  it('routes to the live handle only when the request has no clone field', () => {
    const registry = new PlanningCloneRegistry(fakeBridge() as never);
    const live = { name: 'live' } as unknown as SQLiteDatabaseHandle;
    const id = registry.open({} as SQLiteWasmModule, live);
    expect(registry.route({}, live)).toBe(live);
    expect(registry.route({ clone: id }, live)).not.toBe(live);
  });

  it.each([undefined, null, NaN, 1.5, '1', 999])('refuses a present but invalid or unknown clone (%p) instead of using the live handle', (bad) => {
    const registry = new PlanningCloneRegistry(fakeBridge() as never);
    const live = { name: 'live' } as unknown as SQLiteDatabaseHandle;
    registry.open({} as SQLiteWasmModule, live);
    expect(() => registry.route({ clone: bad }, live)).toThrow();
  });

  it('closeAll frees every clone and never the live handle', () => {
    const bridge = fakeBridge();
    const registry = new PlanningCloneRegistry(bridge as never);
    const live = { name: 'live' } as unknown as SQLiteDatabaseHandle;
    registry.open({} as SQLiteWasmModule, live);
    registry.open({} as SQLiteWasmModule, live);
    registry.closeAll();
    expect(registry.size).toBe(0);
    expect(bridge.close).toHaveBeenCalledTimes(2);
    expect(bridge.close).not.toHaveBeenCalledWith(live);
  });
});

describe('SQLiteCacheManager planning clone off desktop (mobile/WASM snapshot)', () => {
  it('keeps the main-thread export and deserialize copy', async () => {
    const bridge = fakeBridge();
    const manager = Object.create(SQLiteCacheManager.prototype) as SQLiteCacheManager & Record<string, unknown>;
    const live = { name: 'live' } as unknown as SQLiteDatabaseHandle;
    const module = {} as SQLiteWasmModule;
    Object.assign(manager, { bridge, db: live, sqlite3: module, desktop: undefined });

    const clone = await manager.createPlanningClone();
    expect(bridge.exportDatabase).toHaveBeenCalledWith(module, live);
    expect(bridge.deserializeDatabase).toHaveBeenCalledTimes(1);
    await clone.cache.query('SELECT 1');
    expect(bridge.query).toHaveBeenCalledWith(bridge.made[0], 'SELECT 1', undefined);
    await clone.dispose();
    expect(bridge.close).toHaveBeenCalledWith(bridge.made[0]);
    expect(bridge.close).not.toHaveBeenCalledWith(live);
  });

  it('rejects instead of throwing when the cache is not open', async () => {
    const manager = Object.create(SQLiteCacheManager.prototype) as SQLiteCacheManager & Record<string, unknown>;
    Object.assign(manager, { bridge: fakeBridge(), db: null, sqlite3: null, desktop: undefined });
    await expect(manager.createPlanningClone()).rejects.toThrow('SQLite module not initialized');
  });
});
