/**
 * Coverage for the applied-event observer of TaskEventApplier.
 */

import type { TaskEvent } from '../../src/database/interfaces/StorageEvents';
import type { ISQLiteCacheManager, SyncState } from '../../src/database/sync/SyncCoordinator';
import { TaskEventApplier } from '../../src/database/sync/TaskEventApplier';

class RecordingSQLiteCache implements ISQLiteCacheManager {
  readonly runs: Array<{ sql: string; params: unknown[] }> = [];

  async run(sql: string, params: unknown[] = []): Promise<unknown> {
    this.runs.push({ sql, params });
    return undefined;
  }

  async getSyncState(_deviceId: string): Promise<SyncState | null> { return null; }
  async updateSyncState(
    _deviceId: string,
    _lastEventTimestamp: number,
    _fileTimestamps: Record<string, number>
  ): Promise<void> {}
  async isEventApplied(_eventId: string): Promise<boolean> { return false; }
  async markEventApplied(_eventId: string): Promise<void> {}
  async query<T>(_sql: string, _params?: unknown[]): Promise<T[]> { return []; }
  async queryOne<T>(_sql: string, _params?: unknown[]): Promise<T | null> { return null; }
  async clearAllData(): Promise<void> {}
  async rebuildFTSIndexes(): Promise<void> {}
  async save(): Promise<void> {}
}

describe('TaskEventApplier onApplied observer', () => {
  it('notifies once per applied event, after the cache write', async () => {
    const sqlite = new RecordingSQLiteCache();
    const applier = new TaskEventApplier(sqlite);
    const seen: Array<{ id: string; writes: number }> = [];
    applier.onApplied = event => seen.push({ id: event.id, writes: sqlite.runs.length });
    const event = {
      id: 'obs-1', type: 'task_note_unlinked', deviceId: 'd', timestamp: 1, taskId: 'task-1', notePath: 'N.md'
    } as unknown as TaskEvent;
    await applier.apply(event);
    expect(seen).toEqual([{ id: 'obs-1', writes: 1 }]);
  });
});
