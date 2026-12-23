import { webcrypto } from 'node:crypto';
import { TaskExtensionRegistry } from '../../src/agents/taskManager/extension/TaskExtensionPoint';
import type { SQLiteCacheManager } from '../../src/database/storage/SQLiteCacheManager';
import type { JSONLWriter } from '../../src/database/storage/JSONLWriter';
import { RealCache, recordingWriter } from '../helpers/taskExtensionFixture';

beforeAll(() => { Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true }); });

function setup() {
  const cache = new RealCache();
  const writer = recordingWriter();
  const registry = new TaskExtensionRegistry({ sqliteCache: cache as unknown as SQLiteCacheManager, jsonlWriter: writer as unknown as JSONLWriter });
  return { cache, writer, registry };
}

describe('TaskExtensionRegistry', () => {
  it('planMutation does not alter the live cache', async () => {
    const { cache, writer, registry } = setup();
    await cache.seed();
    const before = cache.dump();
    const plan = await registry.planMutation({ kind: 'updateTask', workspaceId: 'w', projectId: 'p', entityId: 't', payload: { status: 'done', addDependencies: ['u'] }, requestId: 'r1' });
    expect(cache.dump()).toBe(before);
    expect(writer.lines).toHaveLength(0);
    expect(plan.events.map(e => e.type)).toEqual(['task_updated', 'task_dependency_added']);
    expect(plan.after.tasks.find(t => t.id === 't')?.status).toBe('done');
    expect(plan.after.dependencies).toEqual([expect.objectContaining({ taskId: 't', dependsOnTaskId: 'u' })]);
  });

  it('readProjectSnapshot returns whole rows with keys in a fixed order', async () => {
    const { cache, registry } = setup();
    await cache.seed();
    await cache.run("INSERT INTO task_dependencies VALUES ('t','u',9)");
    const snapshot = await registry.readProjectSnapshot('p');
    expect(Object.keys(snapshot.project ?? {})).toEqual(['created', 'description', 'id', 'metadataJson', 'name', 'status', 'updated', 'workspaceId']);
    expect(Object.keys(snapshot.tasks[0])).toEqual([...Object.keys(snapshot.tasks[0])].sort());
    expect(snapshot.tasks.map(t => t.id)).toEqual(['t', 'u']);
    expect(snapshot.dependencies).toEqual([{ created: 9, dependsOnTaskId: 'u', taskId: 't' }]);
  });

  it('commitEvents with a bypass skips interceptors, writes JSONL and keeps planned ids', async () => {
    const { cache, writer, registry } = setup();
    await cache.seed();
    const interceptor = jest.fn().mockResolvedValue({ handled: true, entityId: 'x' });
    registry.registerMutationInterceptor(interceptor);
    registry.registerWriteGuard(async () => { throw new Error('guarded'); });
    const observed: string[] = [];
    registry.onTaskEventsApplied((events, origin) => observed.push(origin + ':' + events.map(e => e.id).join(',')));
    const plan = await registry.planMutation({ kind: 'updateTask', workspaceId: 'w', projectId: 'p', entityId: 't', payload: { title: 'novo' }, requestId: 'r2' });
    await registry.commitEvents(plan.events, registry.issueWriteGuardBypass());
    expect(interceptor).not.toHaveBeenCalled();
    expect(writer.lines.map(l => l.path)).toEqual(['tasks/tasks_w.jsonl']);
    expect(writer.lines[0].event.id).toBe(plan.events[0].id);
    expect((await cache.queryOne<{ title: string }>("SELECT title FROM tasks WHERE id='t'"))?.title).toBe('novo');
    expect(await cache.queryOne("SELECT eventId FROM applied_events WHERE eventId = ?", [plan.events[0].id])).not.toBeNull();
    expect(observed).toEqual(['local:' + plan.events[0].id]);
  });

  it('commitEvents refuses a forged token and the second guard owner', async () => {
    const { registry } = setup();
    registry.registerWriteGuard(async () => undefined);
    await expect(registry.commitEvents([], { kind: 'nexus-write-guard-bypass' })).rejects.toThrow('write_guard_bypass_invalid');
    expect(() => registry.registerWriteGuard(async () => undefined)).toThrow('write_guard_already_owned');
  });

  it('replays ready to a late lifecycle listener and silences sync during rebuild', async () => {
    const { registry } = setup();
    registry.emitLifecycle('ready');
    const states: string[] = [];
    registry.onStorageLifecycle(s => states.push(s));
    await Promise.resolve();
    const seen: string[] = [];
    registry.onTaskEventsApplied((_e, origin) => seen.push(origin));
    await registry.duringRebuild(async () => { registry.notifyApplied([{ id: 'e', type: 'task_deleted' } as never], 'sync'); });
    expect(seen).toEqual([]);
    expect(states).toEqual(['ready', 'closing', 'ready']);
  });

  it('announces closing at the start of a full rebuild and ready at the end', async () => {
    const { registry } = setup();
    registry.emitLifecycle('ready');
    const states: string[] = [];
    registry.onStorageLifecycle(s => states.push(s));
    await Promise.resolve();
    states.length = 0;
    await registry.duringRebuild(async () => {
      await registry.duringRebuild(async () => { states.push('inner'); });
      states.push('body');
    });
    expect(states).toEqual(['closing', 'inner', 'body', 'ready']);
  });

  it.each(['first', 'second'] as const)('balances overlapping rebuilds when %s finishes first', async first => {
    const { registry } = setup(); registry.emitLifecycle('ready');
    const states: string[] = []; registry.onStorageLifecycle(s => states.push(s)); await Promise.resolve(); states.length = 0;
    let a!: () => void; let b!: () => void;
    const p = registry.duringRebuild(() => new Promise<void>(resolve => { a = resolve; }));
    const q = registry.duringRebuild(() => new Promise<void>(resolve => { b = resolve; }));
    expect(states).toEqual(['closing']);
    if (first === 'first') { a(); await p; b(); await q; } else { b(); await q; a(); await p; }
    expect(states).toEqual(['closing', 'ready']);
  });

  it('does not overwrite a newer external closing during rebuild', async () => {
    const { registry } = setup(); registry.emitLifecycle('ready');
    const states: string[] = []; registry.onStorageLifecycle(s => states.push(s)); await Promise.resolve(); states.length = 0;
    let done!: () => void;
    const p = registry.duringRebuild(() => new Promise<void>(resolve => { done = resolve; }));
    registry.emitLifecycle('closing'); done(); await p;
    expect(states).toEqual(['closing', 'closing']);
  });

  it('keeps a reentrant closing from a lifecycle listener', async () => {
    const { registry } = setup(); registry.emitLifecycle('ready');
    const states: string[] = [];
    registry.onStorageLifecycle(s => { states.push(s); if (s === 'closing' && states.length === 1) registry.emitLifecycle('closing'); });
    await Promise.resolve(); states.length = 0;
    await registry.duringRebuild(async () => undefined);
    expect(states).toEqual(['closing', 'closing']);
  });

  it('does not emit ready when rebuild began while storage was closing', async () => {
    const { registry } = setup(); registry.emitLifecycle('closing');
    const states: string[] = []; registry.onStorageLifecycle(s => states.push(s));
    await registry.duringRebuild(async () => undefined);
    expect(states).toEqual([]);
  });

  it('balances a failed rebuild when its closing remains current', async () => {
    const { registry } = setup(); registry.emitLifecycle('ready');
    const states: string[] = []; registry.onStorageLifecycle(s => states.push(s)); await Promise.resolve(); states.length = 0;
    await expect(registry.duringRebuild(async () => { throw Error('failure'); })).rejects.toThrow('failure');
    expect(states).toEqual(['closing', 'ready']);
  });

  it('commitEvents is idempotent by event id: the same planned event is written once', async () => {
    const { cache, writer, registry } = setup();
    await cache.seed();
    registry.registerWriteGuard(async () => undefined);
    const observed: string[] = [];
    registry.onTaskEventsApplied((events, origin) => observed.push(origin + ':' + events.length));
    const plan = await registry.planMutation({ kind: 'updateTask', workspaceId: 'w', projectId: 'p', entityId: 't', payload: { title: 'uma vez' }, requestId: 'r3' });
    const token = registry.issueWriteGuardBypass();
    await registry.commitEvents(plan.events, token);
    await registry.commitEvents(plan.events, token);
    expect(writer.lines).toHaveLength(1);
    expect(observed).toEqual(['local:1']);
    expect((await cache.queryOne<{ title: string }>("SELECT title FROM tasks WHERE id='t'"))?.title).toBe('uma vez');
  });

});

describe('write guard on first use after reload', () => {
  function reloaded(required: () => boolean, request: () => void) {
    return new TaskExtensionRegistry({
      sqliteCache: new RealCache() as unknown as SQLiteCacheManager,
      jsonlWriter: recordingWriter() as unknown as JSONLWriter,
      writeGuardRequired: required, requestWriteGuard: request,
    });
  }

  it('refuses service writes, direct writes and cascades while the required guard is absent', async () => {
    const ext = reloaded(() => true, () => undefined);
    expect(() => ext.hasInterceptors()).toThrow('authority_unavailable');
    await expect(ext.guardProject('p', 'service')).rejects.toThrow('authority_unavailable');
    await expect(ext.guardProject('p', 'cascade')).rejects.toThrow('authority_unavailable');
    await expect(ext.intercept({ kind: 'createTask', requestId: 'req', workspaceId: 'w', projectId: 'p', payload: {} })).rejects.toThrow('authority_unavailable');
  });

  it('lets the owner reconnect synchronously and checks the very first project', async () => {
    const request = jest.fn(() => {
      ext.registerWriteGuard(async id => { if (id === 'protected') throw Error('authority_unavailable'); });
      ext.registerMutationInterceptor(async () => ({ handled: false }));
    });
    const ext = reloaded(() => true, request);
    await expect(ext.guardProject('protected', 'service')).rejects.toThrow('authority_unavailable');
    await expect(ext.guardProject('free', 'service')).resolves.toBeUndefined();
    expect(ext.hasInterceptors()).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('keeps independent vaults working and notices when a guard is detached', async () => {
    let required = false;
    const request = jest.fn();
    const ext = reloaded(() => required, request);
    expect(ext.hasInterceptors()).toBe(false);
    await ext.guardProject('free', 'service');
    expect(request).not.toHaveBeenCalled();
    required = true;
    const remove = ext.registerWriteGuard(async () => undefined);
    remove();
    await expect(ext.guardProject('p', 'migration')).rejects.toThrow('authority_unavailable');
    required = false;
    await ext.guardProject('free', 'service');
  });
});
