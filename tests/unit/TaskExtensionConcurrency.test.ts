import { webcrypto } from 'node:crypto';
import { setup } from '../helpers/taskExtensionServiceFixture';
import { TaskExtensionRegistry } from '../../src/agents/taskManager/extension/TaskExtensionPoint';
import { TaskRepository } from '../../src/database/repositories/TaskRepository';
import { QueryCache } from '../../src/database/optimizations/QueryCache';
import type { SQLiteCacheManager } from '../../src/database/storage/SQLiteCacheManager';
import type { JSONLWriter } from '../../src/database/storage/JSONLWriter';
import { RealCache, recordingWriter } from '../helpers/taskExtensionFixture';

beforeAll(() => { Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true }); });

describe('emenda 14: interceptor sem estado de instancia', () => {
  it('um createTask concorrente durante updateTaskCompound passa pelo interceptor', async () => {
    const { writer, registry, service } = await setup();
    const kinds: string[] = [];
    registry.registerMutationInterceptor(async intent => {
      kinds.push(intent.kind + ':' + intent.projectId);
      return intent.projectId === 'q' ? { handled: true, entityId: 'novo' } : { handled: false };
    });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const original = writer.appendEvent.getMockImplementation()!;
    writer.appendEvent.mockImplementationOnce(async (...args: [string, Record<string, unknown>]) => { await gate; return original(...args); });
    const compound = service.updateTaskCompound({ taskId: 't', title: 'novo titulo' });
    await new Promise(resolve => setTimeout(resolve, 20));
    const concurrent = service.createTask('q', { title: 'concorrente' } as never);
    await new Promise(resolve => setTimeout(resolve, 20));
    release();
    await Promise.all([compound, concurrent]);
    expect(kinds).toEqual(['updateTask:p', 'createTask:q']);
    expect(writer.lines.some(l => l.event.type === 'task_created')).toBe(false);
  });
});

describe('emenda 17: moveTask leva o projeto de destino', () => {
  it('a intencao de moveTask traz payload.targetProjectId, mantendo projectId de origem', async () => {
    const { registry, service } = await setup();
    const intents: Array<{ projectId: string; payload: Record<string, unknown> }> = [];
    registry.registerMutationInterceptor(async intent => { intents.push({ projectId: intent.projectId, payload: intent.payload }); return { handled: true, entityId: intent.entityId ?? '' }; });
    await service.moveTask('t', { projectId: 'q' });
    await service.moveTask('t', { parentTaskId: 'u' });
    expect(intents[0].projectId).toBe('p');
    expect(intents[0].payload.targetProjectId).toBe('q');
    expect(intents[1].payload.targetProjectId).toBe('p');
  });
});

describe('emenda 15: leitura consistente', () => {
  async function pendingWrite(cache: { transaction<T>(fn: () => Promise<T>): Promise<T>; run(sql: string, p?: unknown[]): Promise<unknown> }) {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const inside = new Promise<void>(resolve => { entered = resolve; });
    const tx = cache.transaction(async () => {
      await cache.run("INSERT INTO tasks(id,projectId,workspaceId,title,status,priority,created,updated) VALUES ('fantasma','p','w','f','todo','medium',1,1)");
      entered();
      await gate;
      throw new Error('rollback');
    }).catch(() => undefined);
    await inside;
    return { release, tx };
  }

  it('readProjectSnapshot espera a transacao aberta e nao ve linhas revertidas', async () => {
    const { cache, registry } = await setup();
    const { release, tx } = await pendingWrite(cache);
    let resolved = false;
    const snapshot = registry.readProjectSnapshot('p').then(value => { resolved = true; return value; });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(resolved).toBe(false);
    release();
    await tx;
    expect((await snapshot).tasks.map(t => t.id)).toEqual(['t', 'u']);
  });

  it('planMutation clona so depois da transacao aberta e sem a linha revertida', async () => {
    const { cache, registry } = await setup();
    const { release, tx } = await pendingWrite(cache);
    let resolved = false;
    const plan = registry.planMutation({ kind: 'updateTask', workspaceId: 'w', projectId: 'p', entityId: 't', payload: { title: 'x' }, requestId: 'r' }).then(value => { resolved = true; return value; });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(resolved).toBe(false);
    release();
    await tx;
    expect((await plan).after.tasks.map(t => t.id)).toEqual(['t', 'u']);
  });

});

describe('emenda 16: leitura depois do commit da autoridade', () => {
  it('getById com QueryCache real devolve o valor novo depois de commitEvents', async () => {
    const cache = new RealCache(); const writer = recordingWriter(); await cache.seed();
    const queryCache = new QueryCache({ defaultTTL: 60000, maxSize: 50 });
    const registry = new TaskExtensionRegistry({ sqliteCache: cache as unknown as SQLiteCacheManager, jsonlWriter: writer as unknown as JSONLWriter, queryCache });
    registry.registerWriteGuard(async () => undefined);
    const repo = new TaskRepository({ sqliteCache: cache as unknown as SQLiteCacheManager, jsonlWriter: writer as unknown as JSONLWriter, queryCache });
    expect((await repo.getById('t'))?.title).toBe('t');
    const { events } = await registry.planMutation({ kind: 'updateTask', workspaceId: 'w', projectId: 'p', entityId: 't', payload: { title: 'novo' }, requestId: 'r' });
    await registry.commitEvents(events, registry.issueWriteGuardBypass());
    expect((await repo.getById('t'))?.title).toBe('novo');
  });
});
