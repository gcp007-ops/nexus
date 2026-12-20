/**
 * The desktop cache (5.23.1) runs SQLite in a dedicated worker: the manager has
 * no sqlite3 module and no db handle on the main thread. The planning clone of
 * nexus-task-extension must still be obtainable there, stay disposable, and
 * never touch the live cache.
 */
jest.mock('@dao-xyz/sqlite3-vec/wasm', () => jest.fn(), { virtual: true });

import { SQLiteCacheManager } from '../../src/database/storage/SQLiteCacheManager';
import { SQLiteTransactionCoordinator } from '../../src/database/storage/SQLiteTransactionCoordinator';
import type { DesktopCacheRequest } from '../../src/database/storage/DesktopCacheProtocol';
import { planOnClone } from '../../src/agents/taskManager/extension/TaskExtensionPlanning';
import { RealCache } from '../helpers/taskExtensionFixture';

type Db = RealCache['db'];

/** Stand-in for DesktopCacheWorker: the live database and its clones live "in the worker". */
class FakeWorker {
  readonly live = new RealCache();
  readonly clones = new Map<number, { db: Db; dispose(): void }>();
  readonly requests: DesktopCacheRequest[] = [];
  private next = 0;

  private target(request: { clone?: number }): Db {
    if (request.clone === undefined) return this.live.db;
    const clone = this.clones.get(request.clone);
    if (!clone) throw new Error('Planning clone is closed');
    return clone.db;
  }

  call<T>(request: DesktopCacheRequest): Promise<T> {
    this.requests.push(request);
    try {
      return Promise.resolve(this.execute(request) as T);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  private execute(request: DesktopCacheRequest): unknown {
    const r = request as DesktopCacheRequest & { clone?: number; sql?: string; params?: unknown[] };
    switch (request.op) {
      case 'cloneOpen': {
        const made = this.live.createPlanningClone();
        const id = ++this.next;
        this.clones.set(id, { db: (made.cache as unknown as RealCache).db, dispose: made.dispose });
        return id;
      }
      case 'cloneClose': {
        const clone = this.clones.get(request.clone);
        this.clones.delete(request.clone);
        clone?.dispose();
        return undefined;
      }
      case 'exec': this.target(r).exec(r.sql as string); return undefined;
      case 'query': return this.target(r).prepare(r.sql as string).all(...(r.params ?? []));
      case 'queryOne': return this.target(r).prepare(r.sql as string).get(...(r.params ?? [])) ?? null;
      case 'run': {
        const result = this.target(r).prepare(r.sql as string).run(...(r.params ?? [])) as { changes: number };
        return { changes: result.changes, lastInsertRowid: 0 };
      }
      default: throw new Error('unexpected op ' + request.op);
    }
  }
}

function desktopManager(worker: FakeWorker): SQLiteCacheManager {
  const manager = Object.create(SQLiteCacheManager.prototype) as SQLiteCacheManager & Record<string, unknown>;
  manager.desktop = worker;
  manager.db = null;
  manager.sqlite3 = null;
  manager.isInitialized = true;
  manager.hasUnsavedData = false;
  manager.writeGeneration = 0;
  manager.transactionCoordinator = new SQLiteTransactionCoordinator();
  return manager;
}

describe('SQLiteCacheManager planning clone on the desktop worker', () => {
  it('clones from the worker, isolates writes and rollbacks, and disposes the clone', async () => {
    const worker = new FakeWorker();
    await worker.live.seed();
    const manager = desktopManager(worker);
    const before = worker.live.dump();

    const clone = await manager.exclusive(() => Promise.resolve(manager.createPlanningClone()));
    await clone.cache.run("UPDATE tasks SET title = 'planned' WHERE id = ?", ['t']);
    await expect(clone.cache.transaction(async () => {
      await clone.cache.run("UPDATE tasks SET title = 'rolled back' WHERE id = ?", ['u']);
      throw new Error('abort');
    })).rejects.toThrow('abort');

    expect(await clone.cache.queryOne<{ title: string }>('SELECT title FROM tasks WHERE id = ?', ['t'])).toEqual({ title: 'planned' });
    expect(await clone.cache.queryOne<{ title: string }>('SELECT title FROM tasks WHERE id = ?', ['u'])).toEqual({ title: 'u' });
    expect(worker.live.dump()).toBe(before);
    expect((manager as unknown as { hasUnsavedData: boolean }).hasUnsavedData).toBe(false);

    await clone.dispose();
    expect(worker.clones.size).toBe(0);
    await expect(clone.cache.query('SELECT 1')).rejects.toThrow('Planning clone is closed');
  });

  it.each([undefined, null, '1', 1.5, NaN])('throws before any statement when cloneOpen returns %p', async (bad) => {
    const worker = new FakeWorker();
    const call = jest.spyOn(worker, 'call').mockImplementation(((request: DesktopCacheRequest) =>
      Promise.resolve(request.op === 'cloneOpen' ? bad : undefined)) as never);
    const manager = desktopManager(worker);
    await expect(manager.createPlanningClone()).rejects.toThrow('invalid planning clone id');
    expect(call.mock.calls.map(([request]) => (request as DesktopCacheRequest).op)).toEqual(['cloneOpen']);
  });

  it('plans a task update on the worker clone without touching the live cache', async () => {
    const worker = new FakeWorker();
    await worker.live.seed();
    const manager = desktopManager(worker);
    const before = worker.live.dump();

    const plan = await planOnClone(manager, {
      kind: 'updateTask', projectId: 'p', entityId: 't', payload: { status: 'done' }
    } as never);

    expect(plan.events.map(event => event.type)).toContain('task_updated');
    expect(plan.after.tasks.find(task => task.id === 't')?.status).toBe('done');
    expect(worker.live.dump()).toBe(before);
    expect(worker.clones.size).toBe(0);
  });
});
