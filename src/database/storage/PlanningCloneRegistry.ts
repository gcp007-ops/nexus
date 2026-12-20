/**
 * Location: src/database/storage/PlanningCloneRegistry.ts
 * Purpose: In-memory planning clones of the desktop worker's cache.
 *
 * The desktop cache lives in the worker (OPFS), so the main thread has no
 * handle to copy. The worker serializes its live database into a fresh
 * in-memory one and hands out an id; statements addressed to that id never
 * reach the live file, and closing the clone frees it.
 */
import type { SQLiteDatabaseHandle, SQLiteWasmBridge, SQLiteWasmModule } from './SQLiteWasmBridge';

type CloneBridge = Pick<SQLiteWasmBridge, 'exportDatabase' | 'deserializeDatabase' | 'close'>;

export class PlanningCloneRegistry {
  private readonly clones = new Map<number, SQLiteDatabaseHandle>();
  private nextId = 0;

  constructor(private readonly bridge: CloneBridge) {}

  /** Copy the live database into a new in-memory clone and return its id. */
  open(module: SQLiteWasmModule, live: SQLiteDatabaseHandle): number {
    const clone = this.bridge.deserializeDatabase(module, new Uint8Array(this.bridge.exportDatabase(module, live)));
    const id = ++this.nextId;
    this.clones.set(id, clone);
    return id;
  }

  get(id: number): SQLiteDatabaseHandle {
    const clone = this.clones.get(id);
    if (!clone) throw new Error('Planning clone is closed');
    return clone;
  }

  /**
   * The database a statement is addressed to: the live one only when the
   * request carries no `clone` field at all. A present but invalid or unknown
   * `clone` (undefined, NaN, string, closed id) throws instead of falling
   * back to the live cache.
   */
  route(request: { clone?: unknown }, live: SQLiteDatabaseHandle): SQLiteDatabaseHandle {
    if (!Object.prototype.hasOwnProperty.call(request, 'clone')) return live;
    const id = request.clone;
    if (typeof id !== 'number' || !Number.isInteger(id)) throw new Error('Invalid planning clone id');
    return this.get(id);
  }

  close(id: number): void {
    const clone = this.clones.get(id);
    this.clones.delete(id);
    if (clone) this.bridge.close(clone);
  }

  closeAll(): void {
    for (const id of [...this.clones.keys()]) this.close(id);
  }

  get size(): number {
    return this.clones.size;
  }
}
