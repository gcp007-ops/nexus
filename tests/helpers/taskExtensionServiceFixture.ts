import { TaskExtensionRegistry } from '../../src/agents/taskManager/extension/TaskExtensionPoint';
import { TaskService } from '../../src/agents/taskManager/services/TaskService';
import { DAGService } from '../../src/agents/taskManager/services/DAGService';
import { ProjectRepository } from '../../src/database/repositories/ProjectRepository';
import { TaskRepository } from '../../src/database/repositories/TaskRepository';
import { QueryCache } from '../../src/database/optimizations/QueryCache';
import type { SQLiteCacheManager } from '../../src/database/storage/SQLiteCacheManager';
import type { JSONLWriter } from '../../src/database/storage/JSONLWriter';
import { RealCache, recordingWriter } from './taskExtensionFixture';


export async function setup() {
  const cache = new RealCache();
  const writer = recordingWriter();
  const registry = new TaskExtensionRegistry({ sqliteCache: cache as unknown as SQLiteCacheManager, jsonlWriter: writer as unknown as JSONLWriter });
  const deps = {
    sqliteCache: cache as unknown as SQLiteCacheManager,
    jsonlWriter: writer as unknown as JSONLWriter,
    queryCache: new QueryCache({ defaultTTL: 0, maxSize: 10 }),
    taskWriteHooks: registry
  };
  const service = new TaskService(new ProjectRepository(deps), new TaskRepository(deps), new DAGService(), undefined, undefined, undefined, registry);
  await cache.seed();
  return { cache, writer, registry, service };
}

export const guardQ = (registry: TaskExtensionRegistry, seen: Array<[string, string]> = []) =>
  registry.registerWriteGuard(async (projectId, origin) => { seen.push([projectId, origin]); if (projectId === 'q') throw new Error('guarded q'); });

