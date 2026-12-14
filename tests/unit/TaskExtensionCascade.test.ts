import { webcrypto } from 'node:crypto';
import { QueryCache } from '../../src/database/optimizations/QueryCache';
import type { SQLiteCacheManager } from '../../src/database/storage/SQLiteCacheManager';
import type { JSONLWriter } from '../../src/database/storage/JSONLWriter';
import { recordingWriter } from '../helpers/taskExtensionFixture';
import { setup, guardQ } from '../helpers/taskExtensionServiceFixture';

beforeAll(() => { Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true }); });

describe('emenda 13: cascata entre projetos passa pelo guard', () => {
  it('deleteTask recusa quando um filho de outro projeto guardado seria desvinculado, sem efeito parcial', async () => {
    const { cache, writer, registry, service } = await setup();
    await cache.run("UPDATE tasks SET parentTaskId = 't' WHERE id = 'x'");
    const seen: Array<[string, string]> = [];
    guardQ(registry, seen);
    const before = cache.dump();
    await expect(service.deleteTask('t')).rejects.toThrow('guarded q');
    expect(cache.dump()).toBe(before);
    expect(writer.lines).toHaveLength(0);
    expect(seen).toContainEqual(['q', 'cascade']);
  });

  it('deleteProject recusa quando um filho de outro projeto guardado seria desvinculado', async () => {
    const { cache, writer, registry, service } = await setup();
    await cache.run("UPDATE tasks SET parentTaskId = 't' WHERE id = 'x'");
    guardQ(registry);
    const before = cache.dump();
    await expect(service.deleteProject('p')).rejects.toThrow('guarded q');
    expect(cache.dump()).toBe(before);
    expect(writer.lines).toHaveLength(0);
  });

  it('deleteTask e deleteProject recusam quando existe aresta de dependencia para o projeto guardado', async () => {
    const { cache, writer, registry, service } = await setup();
    await cache.run("INSERT INTO task_dependencies VALUES ('x','t',5)");
    await cache.run("INSERT INTO task_dependencies VALUES ('u','x',6)");
    guardQ(registry);
    const before = cache.dump();
    await expect(service.deleteTask('t')).rejects.toThrow('guarded q');
    await expect(service.deleteProject('p')).rejects.toThrow('guarded q');
    expect(cache.dump()).toBe(before);
    expect(writer.lines).toHaveLength(0);
  });

  it('moveTask para ser filho de tarefa do projeto guardado recusa (novo pai)', async () => {
    const { cache, writer, registry, service } = await setup();
    guardQ(registry);
    const before = cache.dump();
    await expect(service.moveTask('t', { parentTaskId: 'x' })).rejects.toThrow('guarded q');
    expect(cache.dump()).toBe(before);
    expect(writer.lines).toHaveLength(0);
  });

  it('moveTask que retira a tarefa de um pai do projeto guardado recusa (pai anterior)', async () => {
    const { cache, writer, registry, service } = await setup();
    await cache.run("UPDATE tasks SET parentTaskId = 'x' WHERE id = 't'");
    guardQ(registry);
    const before = cache.dump();
    await expect(service.moveTask('t', { parentTaskId: 'u' })).rejects.toThrow('guarded q');
    expect(cache.dump()).toBe(before);
    expect(writer.lines).toHaveLength(0);
  });

  it('WorkspaceRepository.delete cobre projetos de outro workspace atingidos pela cascata', async () => {
    const { cache, registry } = await setup();
    const { WorkspaceRepository } = await import('../../src/database/repositories/WorkspaceRepository');
    await cache.run("INSERT INTO workspaces VALUES ('w2','Outro')");
    await cache.run("INSERT INTO projects VALUES ('r','w2','r',NULL,'active',1,1,NULL)");
    await cache.run("INSERT INTO tasks(id,projectId,workspaceId,parentTaskId,title,status,priority,created,updated) VALUES ('c','r','w2','t','c','todo','medium',1,1)");
    const seen: Array<[string, string]> = [];
    registry.registerWriteGuard(async (projectId, origin) => { seen.push([projectId, origin]); if (projectId === 'r') throw new Error('guarded r'); });
    const writer = recordingWriter();
    const repo = new WorkspaceRepository({ sqliteCache: cache as unknown as SQLiteCacheManager, jsonlWriter: writer as unknown as JSONLWriter, queryCache: new QueryCache({ defaultTTL: 0, maxSize: 10 }), taskWriteHooks: registry });
    const before = cache.dump();
    await expect(repo.delete('w')).rejects.toThrow('guarded r');
    expect(cache.dump()).toBe(before);
    expect(writer.lines).toHaveLength(0);
    expect(seen).toContainEqual(['r', 'cascade']);
  });
});

