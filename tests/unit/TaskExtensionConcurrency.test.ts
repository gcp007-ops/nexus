import { webcrypto } from 'node:crypto';
import { setup } from '../helpers/taskExtensionServiceFixture';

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
