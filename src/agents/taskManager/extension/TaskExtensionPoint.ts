/**
 * Location: src/agents/taskManager/extension/TaskExtensionPoint.ts
 * Purpose: Generic extension point over task mutations (protocol nexus-task-extension/v1).
 * Knows nothing about who consumes it. Without a registered interceptor or guard,
 * every task path behaves exactly as upstream.
 */
import type { TaskEvent, BaseStorageEvent } from '../../../database/interfaces/StorageEvents';
import type { JSONLWriter } from '../../../database/storage/JSONLWriter';
import type { SQLiteCacheManager } from '../../../database/storage/SQLiteCacheManager';
import { TaskEventApplier } from '../../../database/sync/TaskEventApplier';
import { taskStreamPath } from '../../../database/repositories/base/workspaceStreamPath';
import { readSnapshot, planOnClone } from './TaskExtensionPlanning';

export const TASK_EXTENSION_PROTOCOL = 'nexus-task-extension/v1' as const;

export type TaskMutationKind =
  | 'createTask' | 'updateTask' | 'moveTask' | 'deleteTask'
  | 'updateProject' | 'archiveProject' | 'deleteProject'
  | 'linkNote' | 'unlinkNote' | 'addDependency' | 'removeDependency';

export interface TaskMutationIntent {
  kind: TaskMutationKind;
  workspaceId: string;
  projectId: string;
  entityId?: string;
  payload: Record<string, unknown>;
  requestId: string;
}

export type OperationalTaskEvent = TaskEvent;
export type WriteGuardOrigin = 'service' | 'cascade' | 'migration';
export type InterceptResult = { handled: false } | { handled: true; entityId: string };
export type MutationInterceptor = (intent: TaskMutationIntent) => Promise<InterceptResult>;
export type WriteGuard = (projectId: string, origin: WriteGuardOrigin) => Promise<void>;
export type AppliedObserver = (events: readonly TaskEvent[], origin: 'local' | 'sync') => void;
export type LifecycleListener = (state: 'ready' | 'closing') => void;

export interface ProjectSnapshot {
  project: Record<string, unknown> | null;
  tasks: Record<string, unknown>[];
  dependencies: Array<{ taskId: string; dependsOnTaskId: string; created: number }>;
  noteLinks: Array<{ taskId: string; notePath: string; linkType: string; created: number }>;
  externalChildren: Array<{ id: string; projectId: string; parentTaskId: string }>;
}

export interface WriteGuardBypass { readonly kind: 'nexus-write-guard-bypass' }

export interface NexusTaskExtensionPoint {
  protocol: typeof TASK_EXTENSION_PROTOCOL;
  registerMutationInterceptor(fn: MutationInterceptor): () => void;
  registerWriteGuard(fn: WriteGuard): () => void;
  onTaskEventsApplied(fn: AppliedObserver): () => void;
  readProjectSnapshot(projectId: string): Promise<ProjectSnapshot>;
  planMutation(intent: TaskMutationIntent): Promise<{ events: OperationalTaskEvent[]; after: ProjectSnapshot }>;
  commitEvents(events: OperationalTaskEvent[], token: WriteGuardBypass): Promise<void>;
  issueWriteGuardBypass(): WriteGuardBypass;
  onStorageLifecycle(fn: LifecycleListener): () => void;
}

/** Narrow surface the repositories see; kept out of the public contract. */
export interface TaskWriteHooks {
  guardProject(projectId: string, origin: WriteGuardOrigin): Promise<void>;
  eventWritten(event: BaseStorageEvent): void;
}

export class TaskExtensionRegistry implements NexusTaskExtensionPoint, TaskWriteHooks {
  readonly protocol = TASK_EXTENSION_PROTOCOL;
  private readonly interceptors: MutationInterceptor[] = [];
  private guard: WriteGuard | null = null;
  private readonly observers = new Set<AppliedObserver>();
  private readonly lifecycle = new Set<LifecycleListener>();
  private readonly bypassTokens = new WeakSet<object>();
  private readonly committedIds = new Set<string>();
  private static readonly COMMITTED_ID_CAP = 10000;
  private lastLifecycle: 'ready' | 'closing' | null = null;
  private rebuildDepth = 0;
  private readonly commitApplier: TaskEventApplier;

  constructor(private readonly deps: { sqliteCache: SQLiteCacheManager; jsonlWriter: JSONLWriter }) {
    // Private applier with no observer: commitEvents notifies once, as 'local'.
    this.commitApplier = new TaskEventApplier(deps.sqliteCache);
  }

  registerMutationInterceptor(fn: MutationInterceptor): () => void {
    this.interceptors.push(fn);
    return () => { const i = this.interceptors.indexOf(fn); if (i >= 0) this.interceptors.splice(i, 1); };
  }

  registerWriteGuard(fn: WriteGuard): () => void {
    if (this.guard) throw new Error('write_guard_already_owned');
    this.guard = fn;
    return () => { if (this.guard === fn) this.guard = null; };
  }

  onTaskEventsApplied(fn: AppliedObserver): () => void {
    this.observers.add(fn);
    return () => { this.observers.delete(fn); };
  }

  onStorageLifecycle(fn: LifecycleListener): () => void {
    this.lifecycle.add(fn);
    if (this.lastLifecycle === 'ready') queueMicrotask(() => { if (this.lifecycle.has(fn)) fn('ready'); });
    return () => { this.lifecycle.delete(fn); };
  }

  issueWriteGuardBypass(): WriteGuardBypass {
    if (!this.guard) throw new Error('write_guard_not_registered');
    const token: WriteGuardBypass = Object.freeze({ kind: 'nexus-write-guard-bypass' as const });
    this.bypassTokens.add(token);
    return token;
  }

  readProjectSnapshot(projectId: string): Promise<ProjectSnapshot> {
    // Quiescent read: waits for an open transaction instead of seeing rows it may roll back.
    return this.deps.sqliteCache.exclusive(() => readSnapshot(this.deps.sqliteCache, projectId));
  }

  planMutation(intent: TaskMutationIntent): Promise<{ events: OperationalTaskEvent[]; after: ProjectSnapshot }> {
    return planOnClone(this.deps.sqliteCache, intent);
  }

  async commitEvents(events: OperationalTaskEvent[], token: WriteGuardBypass): Promise<void> {
    if (!this.bypassTokens.has(token)) throw new Error('write_guard_bypass_invalid');
    const committed: TaskEvent[] = [];
    const batch = new Set<string>();
    await this.deps.sqliteCache.transaction(async () => {
      for (const event of events) {
        // Idempotent by event id: a retried commit never writes or applies the same event twice.
        if (this.committedIds.has(event.id) || batch.has(event.id)) continue;
        batch.add(event.id);
        const workspaceId = await this.workspaceOf(event);
        const written = await this.deps.jsonlWriter.appendPreparedEvent<TaskEvent>(taskStreamPath(workspaceId, 'task'), event);
        await this.commitApplier.apply(written);
        await this.deps.sqliteCache.markEventApplied(written.id);
        committed.push(written);
      }
    });
    for (const id of batch) {
      this.committedIds.add(id);
      if (this.committedIds.size > TaskExtensionRegistry.COMMITTED_ID_CAP) {
        const oldest = this.committedIds.values().next().value;
        if (oldest !== undefined) this.committedIds.delete(oldest);
      }
    }
    this.notifyApplied(committed, 'local');
  }

  // ── host-side surface (assembly, adapter, TaskService, repositories) ──

  async intercept(intent: TaskMutationIntent): Promise<InterceptResult> {
    for (const fn of [...this.interceptors]) {
      const result = await fn(intent);
      if (result.handled) return result;
    }
    return { handled: false };
  }

  hasInterceptors(): boolean { return this.interceptors.length > 0; }

  async guardProject(projectId: string, origin: WriteGuardOrigin): Promise<void> {
    if (this.guard) await this.guard(projectId, origin);
  }

  eventWritten(event: BaseStorageEvent): void {
    this.notifyApplied([event as TaskEvent], 'local');
  }

  notifyApplied(events: readonly TaskEvent[], origin: 'local' | 'sync'): void {
    if (events.length === 0 || (origin === 'sync' && this.rebuildDepth > 0)) return;
    for (const fn of [...this.observers]) {
      try { fn(events, origin); } catch (error) { console.error('[TaskExtension] observer failed:', error); }
    }
  }

  emitLifecycle(state: 'ready' | 'closing'): void {
    this.lastLifecycle = state;
    for (const fn of [...this.lifecycle]) {
      try { fn(state); } catch (error) { console.error('[TaskExtension] lifecycle listener failed:', error); }
    }
  }

  /** Full rebuild replays every stream: silence 'sync' and announce 'ready' again at the end. */
  async duringRebuild<T>(fn: () => Promise<T>): Promise<T> {
    this.rebuildDepth++;
    try { return await fn(); } finally {
      this.rebuildDepth--;
      if (this.rebuildDepth === 0 && this.lastLifecycle === 'ready') this.emitLifecycle('ready');
    }
  }

  private async workspaceOf(event: TaskEvent): Promise<string> {
    const data = (event as { data?: { workspaceId?: string } }).data;
    if (data?.workspaceId) return data.workspaceId;
    const projectId = (event as { projectId?: string }).projectId;
    if (projectId) {
      const row = await this.deps.sqliteCache.queryOne<{ workspaceId: string }>('SELECT workspaceId FROM projects WHERE id = ?', [projectId]);
      if (row) return row.workspaceId;
    }
    const taskId = (event as { taskId?: string }).taskId;
    if (taskId) {
      const row = await this.deps.sqliteCache.queryOne<{ workspaceId: string }>('SELECT workspaceId FROM tasks WHERE id = ?', [taskId]);
      if (row) return row.workspaceId;
    }
    throw new Error('task_event_workspace_unresolved: ' + event.type);
  }
}
