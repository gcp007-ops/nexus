import { VaultEventStore } from '../../src/database/storage/vaultRoot/VaultEventStore';
import { JSONLWriter } from '../../src/database/storage/JSONLWriter';
import { createMockApp } from '../helpers/mockVaultAdapter';

describe('JSONLWriter', () => {
  it('merges primary and fallback read roots without duplicating event ids', async () => {
    const { app } = createMockApp({ withLocalStorage: true, initialFiles: {
      '.obsidian/plugins/claudesidian-mcp/data/conversations/conv_alpha.jsonl': '{"id":"evt-1","deviceId":"a","timestamp":1}\n',
      '.nexus/conversations/conv_alpha.jsonl': '{"id":"evt-1","deviceId":"a","timestamp":1}\n{"id":"evt-2","deviceId":"b","timestamp":2}\n'
    }});

    const writer = new JSONLWriter({
      app,
      basePath: '.obsidian/plugins/claudesidian-mcp/data',
      readBasePaths: ['.obsidian/plugins/claudesidian-mcp/data', '.nexus']
    });

    const events = await writer.readEvents<{ id: string; deviceId: string; timestamp: number }>('conversations/conv_alpha.jsonl');

    expect(events).toEqual([
      { id: 'evt-1', deviceId: 'a', timestamp: 1 },
      { id: 'evt-2', deviceId: 'b', timestamp: 2 }
    ]);
  });

  it('routes vault-root logical files through sharded storage without exposing shards to callers', async () => {
    const { app, adapter } = createMockApp({ withLocalStorage: true, initialFiles: {
      '.nexus/conversations/conv_alpha.jsonl': '{"id":"legacy-evt","deviceId":"legacy","timestamp":1}\n'
    }});

    const vaultEventStore = new VaultEventStore({
      app,
      resolution: {
        resolvedPath: 'Assistant data',
        dataPath: 'Assistant data/data',
        maxShardBytes: 1024
      }
    });

    const writer = new JSONLWriter({
      app,
      basePath: '.nexus',
      readBasePaths: ['.nexus'],
      vaultEventStore
    });

    const appended = await writer.appendEvent(
      'conversations/conv_conv_alpha.jsonl',
      {
        type: 'message',
        conversationId: 'conv_alpha',
        data: { body: 'hello' }
      } as never
    );

    expect(adapter.write).toHaveBeenCalledWith(
      'Assistant data/data/conversations/conv_alpha/shard-000001.jsonl',
      expect.stringContaining('"type":"message"')
    );
    expect(appended.id).toBeDefined();

    const batchEvents = await writer.appendEvents(
      'tasks/tasks_ws-1.jsonl',
      [
        {
          type: 'project_created',
          data: { id: 'p-1', workspaceId: 'ws-1', name: 'Project 1' }
        },
        {
          type: 'project_created',
          data: { id: 'p-2', workspaceId: 'ws-1', name: 'Project 2' }
        }
      ] as never
    );

    expect(batchEvents).toHaveLength(2);
    expect(adapter.write).toHaveBeenCalledWith(
      'Assistant data/data/tasks/tasks_ws-1/shard-000001.jsonl',
      expect.stringContaining('"name":"Project 1"')
    );

    expect(await writer.listFiles('conversations')).toEqual(['conversations/conv_alpha.jsonl']);

    const events = await writer.readEvents<{ id: string; deviceId: string; timestamp: number }>(
      'conversations/conv_conv_alpha.jsonl'
    );

    expect(events.map(event => event.id)).toContain(appended.id);
    expect(events.map(event => event.id)).toContain('legacy-evt');

    expect(await writer.getFileModTime('conversations/conv_conv_alpha.jsonl')).not.toBeNull();
    expect(await writer.getFileSize('conversations/conv_conv_alpha.jsonl')).toBeGreaterThan(0);
    expect(await writer.getEventsNotFromDevice('conversations/conv_conv_alpha.jsonl', writer.getDeviceId())).toEqual([
      expect.objectContaining({ id: 'legacy-evt' })
    ]);
  });
  it('appendPreparedEvent keeps the planned id and writes a repeated id only once', async () => {
    const { app, adapter } = createMockApp({ withLocalStorage: true });
    const vaultEventStore = new VaultEventStore({
      app,
      resolution: { resolvedPath: 'Assistant data', dataPath: 'Assistant data/data', maxShardBytes: 4096 }
    });
    const writer = new JSONLWriter({ app, basePath: '.nexus', readBasePaths: ['.nexus'], vaultEventStore });
    const planned = { id: 'planned-1', type: 'project_created', deviceId: 'planning', timestamp: 1, data: { id: 'p-1', workspaceId: 'ws-1', name: 'P' } };

    const first = await writer.appendPreparedEvent('tasks/tasks_ws-1.jsonl', planned as never);
    const writesAfterFirst = adapter.write.mock.calls.length + adapter.append.mock.calls.length;
    const second = await writer.appendPreparedEvent('tasks/tasks_ws-1.jsonl', planned as never);

    expect(first.id).toBe('planned-1');
    expect(first.deviceId).not.toBe('planning');
    expect(second).toEqual(first);
    expect(adapter.write.mock.calls.length + adapter.append.mock.calls.length).toBe(writesAfterFirst);
    expect((await writer.readEvents('tasks/tasks_ws-1.jsonl')).filter(e => (e as { id: string }).id === 'planned-1')).toHaveLength(1);
  });

  it('appendPreparedEvents writes the stamped batch whole and skips ids it already wrote', async () => {
    const { app } = createMockApp({ withLocalStorage: true });
    const vaultEventStore = new VaultEventStore({
      app,
      resolution: { resolvedPath: 'Assistant data', dataPath: 'Assistant data/data', maxShardBytes: 4096 }
    });
    const writer = new JSONLWriter({ app, basePath: '.nexus', readBasePaths: ['.nexus'], vaultEventStore });
    const mk = (id: string) => ({ id, type: 'task_deleted', taskId: id, deviceId: 'dev-x', timestamp: 7 });
    await writer.appendPreparedEvents('tasks/tasks_ws-1.jsonl', [mk('b-1'), mk('b-2')] as never);
    await writer.appendPreparedEvents('tasks/tasks_ws-1.jsonl', [mk('b-2'), mk('b-3')] as never);
    const events = (await writer.readEvents('tasks/tasks_ws-1.jsonl')) as Array<{ id: string; deviceId: string }>;
    expect(events.map(e => e.id).sort()).toEqual(['b-1', 'b-2', 'b-3']);
    expect(events.every(e => e.deviceId === 'dev-x')).toBe(true);
  });

});
