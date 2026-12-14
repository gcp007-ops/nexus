import { webcrypto } from 'node:crypto';
import { TaskExtensionRegistry } from '../../src/agents/taskManager/extension/TaskExtensionPoint';
import type { SQLiteCacheManager } from '../../src/database/storage/SQLiteCacheManager';
import type { JSONLWriter } from '../../src/database/storage/JSONLWriter';
import { RealCache, recordingWriter } from '../helpers/taskExtensionFixture';

beforeAll(() => { Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true }); });

function build(cache: RealCache, writer: ReturnType<typeof recordingWriter>, extra: Record<string, unknown> = {}) {
  return new TaskExtensionRegistry({ sqliteCache: cache as unknown as SQLiteCacheManager, jsonlWriter: writer as unknown as JSONLWriter, ...extra } as never);
}

async function plan(registry: TaskExtensionRegistry, payload: Record<string, unknown> = { title: 'novo' }) {
  return registry.planMutation({ kind: 'updateTask', workspaceId: 'w', projectId: 'p', entityId: 't', payload, requestId: 'r' });
}

describe('emenda 16: commitEvents', () => {
  it('filterCommitted devolve ids do cache e do stream, e funciona numa instancia nova', async () => {
    const cache = new RealCache(); const writer = recordingWriter(); await cache.seed();
    const first = build(cache, writer); first.registerWriteGuard(async () => undefined);
    const { events } = await plan(first);
    await first.commitEvents(events, first.issueWriteGuardBypass());
    // so no stream: o cache perdeu o registro (por exemplo, cache.db nao salvo antes da queda)
    await cache.run('DELETE FROM applied_events');
    const restarted = build(cache, writer);
    expect(await restarted.filterCommitted([events[0].id, 'desconhecido'])).toEqual([events[0].id]);
    // so no cache
    await cache.markEventApplied('so-cache');
    expect(await restarted.filterCommitted(['so-cache', 'desconhecido'])).toEqual(['so-cache']);
  });

  it('commitEvents depois de um reinicio nao grava de novo o que o stream ja tem', async () => {
    const cache = new RealCache(); const writer = recordingWriter(); await cache.seed();
    const first = build(cache, writer); first.registerWriteGuard(async () => undefined);
    const { events } = await plan(first);
    await first.commitEvents(events, first.issueWriteGuardBypass());
    const restarted = build(cache, writer); restarted.registerWriteGuard(async () => undefined);
    await restarted.commitEvents(events, restarted.issueWriteGuardBypass());
    expect(writer.lines).toHaveLength(1);
  });

  it('lote que falha no meio nao deixa nada no stream nem no cache', async () => {
    const cache = new RealCache(); const writer = recordingWriter(); await cache.seed();
    const registry = build(cache, writer); registry.registerWriteGuard(async () => undefined);
    const { events } = await plan(registry);
    const ghost = { id: 'fantasma', type: 'task_updated', taskId: 'inexistente', data: { title: 'x' }, deviceId: 'planning', timestamp: 1 };
    const before = cache.dump();
    await expect(registry.commitEvents([...events, ghost as never], registry.issueWriteGuardBypass())).rejects.toThrow('task_event_workspace_unresolved');
    expect(writer.lines).toHaveLength(0);
    expect(cache.dump()).toBe(before);
  });

  it('falha do stream desfaz o cache', async () => {
    const cache = new RealCache(); const writer = recordingWriter(); await cache.seed();
    const registry = build(cache, writer); registry.registerWriteGuard(async () => undefined);
    const { events } = await plan(registry);
    const before = cache.dump();
    writer.appendPreparedEvents.mockRejectedValueOnce(new Error('disco cheio'));
    await expect(registry.commitEvents(events, registry.issueWriteGuardBypass())).rejects.toThrow('disco cheio');
    expect(cache.dump()).toBe(before);
    expect(writer.lines).toHaveLength(0);
  });

  it('recusa lote que atravessa mais de um stream', async () => {
    const cache = new RealCache(); const writer = recordingWriter(); await cache.seed();
    await cache.run("INSERT INTO workspaces VALUES ('w2','Outro')");
    await cache.run("INSERT INTO tasks(id,projectId,workspaceId,title,status,priority,created,updated) VALUES ('c','q','w2','c','todo','medium',1,1)");
    const registry = build(cache, writer); registry.registerWriteGuard(async () => undefined);
    const mk = (id: string, taskId: string) => ({ id, type: 'task_updated', taskId, data: { title: id }, deviceId: 'planning', timestamp: 1 }) as never;
    await expect(registry.commitEvents([mk('e1', 't'), mk('e2', 'c')], registry.issueWriteGuardBypass())).rejects.toThrow('task_events_multiple_streams');
    expect(writer.lines).toHaveLength(0);
  });

  it('depois do commit invalida o QueryCache e avisa o quadro; em rollback nao avisa', async () => {
    const cache = new RealCache(); const writer = recordingWriter(); await cache.seed();
    const queryCache = { invalidateByType: jest.fn() };
    const taskBoard = { notify: jest.fn() };
    const registry = build(cache, writer, { queryCache, taskBoard }); registry.registerWriteGuard(async () => undefined);
    const { events } = await plan(registry, { title: 'novo', addDependencies: ['u'] });
    writer.appendPreparedEvents.mockRejectedValueOnce(new Error('falha'));
    await expect(registry.commitEvents(events, registry.issueWriteGuardBypass())).rejects.toThrow('falha');
    expect(queryCache.invalidateByType).not.toHaveBeenCalled();
    expect(taskBoard.notify).not.toHaveBeenCalled();
    await registry.commitEvents(events, registry.issueWriteGuardBypass());
    expect(queryCache.invalidateByType.mock.calls.map(c => c[0]).sort()).toEqual(['project', 'task']);
    expect(taskBoard.notify).toHaveBeenCalledWith({ workspaceId: 'w', entity: 'task', action: 'updated', taskId: 't', projectId: 'p' });
  });

  it('lote com task_created seguido de vinculo e dependencia da tarefa nova resolve o stream em ordem', async () => {
    const cache = new RealCache(); const writer = recordingWriter(); await cache.seed();
    const registry = build(cache, writer); registry.registerWriteGuard(async () => undefined);
    const planned = await registry.planMutation({ kind: 'createTask', workspaceId: 'w', projectId: 'p', payload: { title: 'nova', linkedNotes: ['N.md'], dependsOn: ['u'] }, requestId: 'rc' });
    expect(planned.events.map(e => e.type)).toEqual(['task_created', 'task_dependency_added', 'task_note_linked']);
    await registry.commitEvents(planned.events, registry.issueWriteGuardBypass());
    expect(writer.lines.map(l => l.event.type)).toEqual(['task_created', 'task_dependency_added', 'task_note_linked']);
    expect(await cache.query('SELECT * FROM task_dependencies WHERE dependsOnTaskId = ?', ['u'])).toHaveLength(1);
    expect(await cache.query('SELECT * FROM task_note_links WHERE notePath = ?', ['N.md'])).toHaveLength(1);
  });

  it('id que esta no stream mas nao no cache e aplicado ao cache sem nova linha', async () => {
    const cache = new RealCache(); const writer = recordingWriter(); await cache.seed();
    const first = build(cache, writer); first.registerWriteGuard(async () => undefined);
    const { events } = await plan(first, { title: 'do stream' });
    // append deu certo, o COMMIT do cache nao: o stream tem o evento, o cache nao.
    writer.lines.push({ path: 'tasks/tasks_w.jsonl', event: { ...events[0], deviceId: 'dev', timestamp: 4242 } as never });
    const registry = build(cache, writer); registry.registerWriteGuard(async () => undefined);
    await registry.commitEvents(events, registry.issueWriteGuardBypass());
    expect(writer.lines).toHaveLength(1);
    expect((await cache.queryOne<{ title: string }>("SELECT title FROM tasks WHERE id='t'"))?.title).toBe('do stream');
    expect(await cache.isEventApplied(events[0].id)).toBe(true);
  });
});
