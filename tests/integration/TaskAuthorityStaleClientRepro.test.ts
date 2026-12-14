/** Reprodução do defeito de 14/12/2026 (OBS-2026-12-14): cliente com cache atrasado e projeto recém-admitido.
 * Na receita nexus-task-authority-continuity (3e160d3f) o replay do diário no cliente compara o baselineHash do
 * servidor com o SELECT do cache local (TaskCoordinationRepository.ts:175) e derruba a escrita em TODOS os projetos. */
import { fixture, RealCache } from '../helpers/taskAuthorityFixture';
import { TaskCoordinationRepository } from '../../src/database/repositories/TaskCoordinationRepository';
import { TaskAuthorityRuntime } from '../../src/agents/taskManager/authority/TaskAuthorityRuntime';
import { QueryCache } from '../../src/database/optimizations/QueryCache';
import { TaskService } from '../../src/agents/taskManager/services/TaskService';
import { ProjectRepository } from '../../src/database/repositories/ProjectRepository';
import { TaskRepository } from '../../src/database/repositories/TaskRepository';
import { DAGService } from '../../src/agents/taskManager/services/DAGService';
import type { SQLiteCacheManager } from '../../src/database/storage/SQLiteCacheManager';
import type { IStorageAdapter } from '../../src/database/interfaces/IStorageAdapter';

async function cenario() {
  const f = await fixture();
  // Servidor: o projeto q ganha uma tarefa (x2) pelo sync legado e logo é admitido (campanha do Dream).
  await f.cache.run("INSERT INTO tasks(id,projectId,workspaceId,title,status,priority,created,updated) VALUES ('x2','q','w','x2','todo','medium',2,2)");
  await f.admit('q');
  // Cliente: mesmo diário (mesma pasta sincronizada), cache atrasado: não ingeriu x2.
  const stale = new RealCache(); await stale.seed();
  const repo = new TaskCoordinationRepository({ app: f.app, sqliteCache: stale as unknown as SQLiteCacheManager, queryCache: new QueryCache({}), getDataPath: () => 'Store/data' });
  const runtime = new TaskAuthorityRuntime({ taskCoordination: repo, waitForQueryReady: async () => true } as unknown as IStorageAdapter);
  const deps = { sqliteCache: stale as unknown as SQLiteCacheManager, jsonlWriter: { appendEvent: jest.fn(async (_p: string, e: Record<string, unknown>) => e) } as never, queryCache: new QueryCache({}), taskMutationGuard: (id: string) => repo.assertLegacyMutationAllowed(id) };
  const service = new TaskService(new ProjectRepository(deps), new TaskRepository(deps), new DAGService(), undefined, undefined, undefined, runtime);
  return { f, stale, repo, service };
}

describe('defeito 14/12: cliente com cache atrasado e projeto recém-admitido', () => {
  it('caracterização: o replay do cliente lança coordination baseline mismatch', async () => {
    const { f, stale, repo } = await cenario();
    try { await expect(repo.replay()).rejects.toThrow('coordination baseline mismatch'); }
    finally { stale.db.close(); await f.cleanup(); }
  });
  it('caracterização: escrita em projeto NÃO admitido (p) também cai', async () => {
    const { f, stale, service } = await cenario();
    try { await expect(service.createTask('p', { title: 'nova' } as never)).rejects.toThrow('coordination baseline mismatch'); }
    finally { stale.db.close(); await f.cleanup(); }
  });
  // Critério 3 da INI: o mesmo aceite que o desenho novo cumpre FALHA aqui (jest it.failing).
  it.failing('aceite: os demais projetos seguem aceitando escrita', async () => {
    const { f, stale, service } = await cenario();
    try { const id = await service.createTask('p', { title: 'nova' } as never); expect(typeof id).toBe('string'); }
    finally { stale.db.close(); await f.cleanup(); }
  });
});

describe('controles', () => {
  it('controle positivo: o mesmo cliente com x2 ingerido cria em p', async () => {
    const { f, stale, service } = await cenario();
    try {
      await stale.run("INSERT INTO tasks(id,projectId,workspaceId,title,status,priority,created,updated) VALUES ('x2','q','w','x2','todo','medium',2,2)");
      const id = await service.createTask('p', { title: 'nova' } as never); expect(typeof id).toBe('string');
    } finally { stale.db.close(); await f.cleanup(); }
  });
  it('caracterização: createTask no projeto recém-admitido (q) cai com a mesma mensagem', async () => {
    const { f, stale, service } = await cenario();
    try { await expect(service.createTask('q', { title: 'nova' } as never)).rejects.toThrow('coordination baseline mismatch'); }
    finally { stale.db.close(); await f.cleanup(); }
  });
});
