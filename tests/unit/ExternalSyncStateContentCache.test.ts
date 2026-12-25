/**
 * A state another device changed must not keep answering from the body this
 * device read before the sync.
 *
 * Scenario (two desktops sharing the event store): device A archives a state
 * that device B had already loaded. B applies A's `state_updated` event —
 * `listStates` on B hides the state as archived — but `archiveState --restore`
 * on B reads the body and answers "is not archived" until Obsidian is
 * restarted. `StateRepository` keeps every state body it has read in
 * `stateContentCache`, which only its own writes invalidate; the external-sync
 * paths cleared the shared `QueryCache` and left that map alone.
 *
 * Real pieces: node:sqlite with the production schema, the production
 * `StateRepository`, `QueryCache` and `StorageMaintenanceService`. The sync
 * coordinator is a stand-in that does what reconcile does for one external
 * `state_updated`: the event is in the event store and the denormalized
 * `isArchived` column is updated.
 */

import { StateRepository } from '../../src/database/repositories/StateRepository';
import { QueryCache } from '../../src/database/optimizations/QueryCache';
import { StorageMaintenanceService, type StorageMaintenanceDeps } from '../../src/database/adapters/lifecycle/StorageMaintenanceService';
import { SCHEMA_SQL } from '../../src/database/schema/schema';
import type { RepositoryDependencies } from '../../src/database/repositories/base/BaseRepository';
import type { StateSavedEvent, StateUpdatedEvent } from '../../src/database/interfaces/StorageEvents';

interface NodeSqliteDb {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): unknown;
    all(...params: unknown[]): Record<string, unknown>[];
    get(...params: unknown[]): Record<string, unknown> | undefined;
  };
}

function loadNodeSqlite(): (new (path: string) => NodeSqliteDb) | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return (require('node:sqlite') as { DatabaseSync: new (path: string) => NodeSqliteDb }).DatabaseSync;
  } catch {
    return null;
  }
}

const DatabaseSync = loadNodeSqlite();
const describeWithSqlite = DatabaseSync ? describe : describe.skip;

const snapshot = (isArchived: boolean) => ({
  workspace: null,
  recentTraces: [],
  contextFiles: [],
  metadata: { createdBy: 'test', version: '1', creationMethod: 'manual', isArchived }
});

function setup() {
  const db = new DatabaseSync!(':memory:');
  db.exec(SCHEMA_SQL.replace(
    /CREATE VIRTUAL TABLE IF NOT EXISTS (\w+) USING vec0\([\s\S]*?\);/g,
    'CREATE TABLE IF NOT EXISTS $1 (rowid INTEGER PRIMARY KEY);'
  ));
  const params = (p: unknown[] = []) => p.map(v => (v === undefined ? null : v));
  const cache = {
    run: async (sql: string, p?: unknown[]) => db.prepare(sql).run(...params(p)),
    query: async <T>(sql: string, p?: unknown[]) => db.prepare(sql).all(...params(p)) as T[],
    queryOne: async <T>(sql: string, p?: unknown[]) => (db.prepare(sql).get(...params(p)) ?? null) as T | null,
    transaction: async <T>(fn: () => Promise<T>) => fn()
  };

  // Device B's event store and cache: the state as B saved and loaded it.
  const events: Array<StateSavedEvent | StateUpdatedEvent> = [{
    id: 'e1', type: 'state_saved', deviceId: 'device-b', timestamp: 1,
    workspaceId: 'w1', sessionId: 's1',
    data: { id: 'st1', name: 'Checkpoint', created: 1, stateJson: JSON.stringify(snapshot(false)) }
  } as StateSavedEvent];
  db.prepare("INSERT INTO workspaces (id, name, rootFolder, created, lastAccessed) VALUES ('w1', 'Research', '/', 1, 1)").run();
  db.prepare("INSERT INTO sessions (id, workspaceId, name) VALUES ('s1', 'w1', 'Session')").run();
  db.prepare("INSERT INTO states (id, sessionId, workspaceId, name, created, isArchived) VALUES ('st1', 's1', 'w1', 'Checkpoint', 1, 0)").run();

  const queryCache = new QueryCache();
  const repo = new StateRepository({
    sqliteCache: cache,
    jsonlWriter: { readEvents: async () => events },
    queryCache
  } as unknown as RepositoryDependencies);

  // What reconcile does when device A's archive reaches this device.
  const applyArchiveFromDeviceA = async () => {
    events.push({
      id: 'e2', type: 'state_updated', deviceId: 'device-a', timestamp: 2,
      workspaceId: 'w1', sessionId: 's1', stateId: 'st1',
      data: { stateJson: JSON.stringify(snapshot(true)) }
    } as StateUpdatedEvent);
    db.prepare("UPDATE states SET isArchived = 1 WHERE id = 'st1'").run();
  };

  const deps = (coordinator: Record<string, unknown>, pipeline: unknown) => ({
    getSyncCoordinator: () => coordinator,
    getReconcilePipeline: () => pipeline,
    getQueryCache: () => queryCache,
    clearStateContentCache: () => repo.clearContentCache(),
    reconcileMissingWorkspaces: async () => 0,
    reconcileMissingConversations: async () => 0,
    reconcileMissingTasks: async () => 0
  } as unknown as StorageMaintenanceDeps);

  const archivedInBody = async () =>
    ((await repo.getStateData('st1'))?.content as ReturnType<typeof snapshot>).metadata.isArchived;

  return { db, repo, applyArchiveFromDeviceA, deps, archivedInBody };
}

describeWithSqlite('external sync drops the cached state bodies', () => {
  it('watcher-triggered reconcile: getStateData answers with the body the other device wrote', async () => {
    const { db, applyArchiveFromDeviceA, deps, archivedInBody } = setup();
    expect(await archivedInBody()).toBe(false); // device B has read the state

    const maintenance = new StorageMaintenanceService(
      deps({ reconcileStream: applyArchiveFromDeviceA }, {})
    );
    await maintenance.handleExternalJsonlChange([
      { category: 'workspaces', streamId: 'ws_w1', businessId: 'w1', samplePath: 'workspaces/ws_w1/shard-000001.jsonl' }
    ]);

    expect(db.prepare("SELECT isArchived FROM states WHERE id = 'st1'").get()?.isArchived).toBe(1);
    // Pre-fix: false — the body cached before the sync, while SQL says archived.
    expect(await archivedInBody()).toBe(true);
  });

  it('manual sync: getStateData answers with the body the other device wrote', async () => {
    const { applyArchiveFromDeviceA, deps, archivedInBody } = setup();
    expect(await archivedInBody()).toBe(false);

    const maintenance = new StorageMaintenanceService(deps({
      sync: async () => {
        await applyArchiveFromDeviceA();
        return { success: true, eventsApplied: 1, eventsSkipped: 0, errors: [], duration: 0, filesProcessed: [], lastSyncTimestamp: 2 };
      }
    }, null));
    await maintenance.sync();

    // Pre-fix: false.
    expect(await archivedInBody()).toBe(true);
  });
});
