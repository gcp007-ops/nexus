/**
 * Location: src/agents/taskManager/extension/TaskExtensionPoint.ts
 * Purpose: Generic extension point over task mutations (protocol nexus-task-extension/v1).
 * Vaults without an explicit guard requirement retain upstream behaviour.
 */
import type { TaskEvent, BaseStorageEvent } from '../../../database/interfaces/StorageEvents';
import type { JSONLWriter } from '../../../database/storage/JSONLWriter';
import type { SQLiteCacheManager } from '../../../database/storage/SQLiteCacheManager';
import { TaskEventApplier } from '../../../database/sync/TaskEventApplier';
import { taskStreamPath } from '../../../database/repositories/base/workspaceStreamPath';
import type { QueryCache } from '../../../database/optimizations/QueryCache';
import type { TaskBoardNotifier, TaskBoardEventPayload } from '../services/TaskService';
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
  /** Ids (of those given) already written, read from the stream or the cache; survives a restart. Optional and additive. */
  filterCommitted?(eventIds: string[]): Promise<string[]>;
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
  private lastLifecycle: 'ready' | 'closing' | null = null;
  private lifecycleRevision = 0;
  private rebuildClosingRevision: number | null = null;
  private rebuildDepth = 0;
  private readonly commitApplier: TaskEventApplier;

  constructor(private readonly deps: {
    sqliteCache: SQLiteCacheManager;
    jsonlWriter: JSONLWriter;
    /** After a commit the cache of reads is dropped, as the sync path does. */
    queryCache?: Pick<QueryCache, 'invalidateByType'>;
    /** After a commit the task board is told what changed. */
    taskBoard?: TaskBoardNotifier;
    writeGuardRequired?: () => boolean;
    requestWriteGuard?: () => void;
  }) {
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

  async filterCommitted(eventIds: string[]): Promise<string[]> {
    const wanted = [...new Set(eventIds)];
    const applied = await this.appliedIds(wanted);
    const rest = wanted.filter(id => !applied.has(id));
    if (rest.length > 0) {
      // Stream-only ids: no stream is known from an id, so every task stream is read.
      const files = (await this.deps.jsonlWriter.listFiles('tasks')).filter(path => path.endsWith('.jsonl'));
      for (const id of (await this.eventsInStreams(files, rest)).keys()) applied.add(id);
    }
    return eventIds.filter((id, index) => applied.has(id) && eventIds.indexOf(id) === index);
  }

  async commitEvents(events: OperationalTaskEvent[], token: WriteGuardBypass): Promise<void> {
    if (!this.bypassTokens.has(token)) throw new Error('write_guard_bypass_invalid');
    const committed: TaskEvent[] = [];
    const workspaces = new Map<string, string>();
    await this.deps.sqliteCache.transaction(async () => {
      // Whatever the cache already holds is never applied twice.
      const unique = [...new Map(events.map(event => [event.id, event])).values()];
      const applied = await this.appliedIds(unique.map(event => event.id));
      const pending = unique.filter(event => !applied.has(event.id));
      if (pending.length === 0) return;
      const stream = taskStreamPath(await this.workspaceOf(pending[0]), 'task');
      // Ids the stream already has (append worked, the cache commit did not) are applied from the
      // stream's own copy, whose timestamp feeds the created columns, and are not appended again.
      const inStream = await this.eventsInStreams([stream], pending.map(event => event.id));
      const toAppend: TaskEvent[] = [];
      // In order: a later event may resolve its workspace through a row an earlier one created.
      for (const event of pending) {
        const workspaceId = await this.workspaceOf(event);
        if (taskStreamPath(workspaceId, 'task') !== stream) throw new Error('task_events_multiple_streams');
        workspaces.set(event.id, workspaceId);
        const existing = inStream.get(event.id);
        const stamped = existing ?? ({ ...event, deviceId: this.deps.jsonlWriter.getDeviceId(), timestamp: Date.now() });
        await this.commitApplier.apply(stamped);
        await this.deps.sqliteCache.markEventApplied(stamped.id);
        if (!existing) toAppend.push(stamped);
        committed.push(stamped);
      }
      // The stream goes last, in one write: a failure on either side rolls the cache back
      // and leaves nothing of the batch in the stream.
      await this.deps.jsonlWriter.appendPreparedEvents<TaskEvent>(stream, toAppend);
    });
    if (committed.length === 0) return;
    this.deps.queryCache?.invalidateByType('task');
    this.deps.queryCache?.invalidateByType('project');
    await this.notifyBoard(committed, workspaces);
    this.notifyApplied(committed, 'local');
  }

  private async appliedIds(ids: string[]): Promise<Set<string>> {
    const applied = new Set<string>();
    for (const id of ids) if (await this.deps.sqliteCache.isEventApplied(id)) applied.add(id);
    return applied;
  }

  private async eventsInStreams(paths: string[], wanted: string[]): Promise<Map<string, TaskEvent>> {
    const found = new Map<string, TaskEvent>();
    const set = new Set(wanted);
    for (const path of paths) {
      for (const event of await this.deps.jsonlWriter.readEvents<TaskEvent>(path)) if (set.has(event.id)) found.set(event.id, event);
    }
    return found;
  }

  private async notifyBoard(events: readonly TaskEvent[], workspaces: Map<string, string>): Promise<void> {
    const board = this.deps.taskBoard;
    if (!board) return;
    for (const event of events) {
      try {
        const workspaceId = workspaces.get(event.id);
        if (!workspaceId) continue;
        const payload = await this.boardPayload(event, workspaceId);
        if (payload) board.notify(payload);
      } catch (error) { console.error('[TaskExtension] board notice failed:', error); }
    }
  }

  private async boardPayload(event: TaskEvent, workspaceId: string): Promise<TaskBoardEventPayload | null> {
    switch (event.type) {
      case 'project_created': return { workspaceId, entity: 'project', action: 'created', projectId: event.data.id };
      case 'project_updated': return { workspaceId, entity: 'project', action: 'updated', projectId: event.projectId };
      case 'project_deleted': return { workspaceId, entity: 'project', action: 'deleted', projectId: event.projectId };
      case 'task_created': return { workspaceId, entity: 'task', action: 'created', taskId: event.data.id, projectId: event.data.projectId };
      case 'task_deleted': return { workspaceId, entity: 'task', action: 'deleted', taskId: event.taskId };
      default: {
        const row = await this.deps.sqliteCache.queryOne<{ projectId: string }>('SELECT projectId FROM tasks WHERE id = ?', [event.taskId]);
        return { workspaceId, entity: 'task', action: 'updated', taskId: event.taskId, projectId: row?.projectId };
      }
    }
  }

  // ── host-side surface (assembly, adapter, TaskService, repositories) ──

  // A new registry is usable before the host's next poll. Ask for a synchronous
  // reattachment before selecting the legacy path. Reads and sync do not wait.
  private ensureWriteGuard(): void {
    if (this.guard || !this.deps.writeGuardRequired?.()) return;
    this.deps.requestWriteGuard?.();
    if (!this.guard) throw new Error('authority_unavailable');
  }

  async intercept(intent: TaskMutationIntent): Promise<InterceptResult> {
    this.ensureWriteGuard();
    for (const fn of [...this.interceptors]) {
      const result = await fn(intent);
      if (result.handled) return result;
    }
    return { handled: false };
  }

  hasInterceptors(): boolean {
    this.ensureWriteGuard();
    return this.interceptors.length > 0;
  }

  async guardProject(projectId: string, origin: WriteGuardOrigin): Promise<void> {
    this.ensureWriteGuard();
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
    this.lifecycleRevision++;
    this.lastLifecycle = state;
    for (const fn of [...this.lifecycle]) {
      try { fn(state); } catch (error) { console.error('[TaskExtension] lifecycle listener failed:', error); }
    }
  }

  /** Full rebuild replays every stream: silence 'sync' and announce 'closing' at the start and 'ready' at the end. */
  async duringRebuild<T>(fn: () => Promise<T>): Promise<T> {
    const announce = this.rebuildDepth === 0 && this.lastLifecycle === 'ready';
    this.rebuildDepth++;
    if (announce) {
      // Reserve the revision before notifying listeners: a reentrant lifecycle
      // event must supersede, rather than become owned by this rebuild.
      this.rebuildClosingRevision = this.lifecycleRevision + 1;
      this.emitLifecycle('closing');
    }
    try { return await fn(); } finally {
      this.rebuildDepth--;
      if (this.rebuildDepth === 0) {
        const ownedClosing = this.rebuildClosingRevision === this.lifecycleRevision && this.lastLifecycle === 'closing';
        this.rebuildClosingRevision = null;
        if (ownedClosing) this.emitLifecycle('ready');
      }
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
