/**
 * Location: src/agents/taskManager/extension/TaskExtensionPlanning.ts
 * Purpose: Deterministic project snapshot and side-effect-free mutation planning
 * on a disposable SQLite clone. The live cache and the JSONL store are never touched.
 */
import type { TaskEvent, BaseStorageEvent } from '../../../database/interfaces/StorageEvents';
import type { JSONLWriter } from '../../../database/storage/JSONLWriter';
import type { SQLiteCacheManager } from '../../../database/storage/SQLiteCacheManager';
import { QueryCache } from '../../../database/optimizations/QueryCache';
import { ProjectRepository } from '../../../database/repositories/ProjectRepository';
import { TaskRepository } from '../../../database/repositories/TaskRepository';
import { generateUUID } from '../../../utils/uuid';
import { DAGService } from '../services/DAGService';
import { TaskService, type TaskUpdateMutation } from '../services/TaskService';
import type { CreateTaskData, UpdateProjectData, LinkType } from '../types';
import type { ProjectSnapshot, TaskMutationIntent } from './TaskExtensionPoint';

type Reader = Pick<SQLiteCacheManager, 'query' | 'queryOne'>;

const PROJECT_COLUMNS = 'id, workspaceId, name, description, status, created, updated, metadataJson';
const TASK_COLUMNS = 'id, projectId, workspaceId, parentTaskId, title, description, status, priority, created, updated, completedAt, dueDate, assignee, tagsJson, metadataJson';

export async function readSnapshot(cache: Reader, projectId: string): Promise<ProjectSnapshot> {
  const project = await cache.queryOne<Record<string, unknown>>('SELECT ' + PROJECT_COLUMNS + ' FROM projects WHERE id = ?', [projectId]);
  const tasks = await cache.query<Record<string, unknown>>('SELECT ' + TASK_COLUMNS + ' FROM tasks WHERE projectId = ? ORDER BY id', [projectId]);
  const dependencies = await cache.query<{ taskId: string; dependsOnTaskId: string; created: number }>(
    'SELECT d.taskId, d.dependsOnTaskId, d.created FROM task_dependencies d ' +
    'LEFT JOIN tasks t ON t.id = d.taskId LEFT JOIN tasks o ON o.id = d.dependsOnTaskId ' +
    'WHERE t.projectId = ? OR o.projectId = ? ORDER BY d.taskId, d.dependsOnTaskId', [projectId, projectId]);
  const noteLinks = await cache.query<{ taskId: string; notePath: string; linkType: string; created: number }>(
    'SELECT l.taskId, l.notePath, l.linkType, l.created FROM task_note_links l JOIN tasks t ON t.id = l.taskId ' +
    'WHERE t.projectId = ? ORDER BY l.taskId, l.notePath', [projectId]);
  const externalChildren = await cache.query<{ id: string; projectId: string; parentTaskId: string }>(
    'SELECT c.id, c.projectId, c.parentTaskId FROM tasks c JOIN tasks p ON p.id = c.parentTaskId ' +
    'WHERE p.projectId = ? AND c.projectId <> ? ORDER BY c.id', [projectId, projectId]);
  return { project, tasks, dependencies, noteLinks, externalChildren };
}

/** JSONL stand-in that only records what the repositories would have written. */
class CaptureWriter {
  readonly events: TaskEvent[] = [];
  appendEvent<T extends BaseStorageEvent>(_path: string, data: Omit<T, 'id' | 'deviceId' | 'timestamp'>): Promise<T> {
    const event = { ...data, id: generateUUID(), deviceId: 'planning', timestamp: Date.now() } as T;
    this.events.push(event as unknown as TaskEvent);
    return Promise.resolve(event);
  }
}

export async function planOnClone(live: SQLiteCacheManager, intent: TaskMutationIntent): Promise<{ events: TaskEvent[]; after: ProjectSnapshot }> {
  const clone = live.createPlanningClone();
  try {
    const writer = new CaptureWriter();
    const deps = { sqliteCache: clone.cache, jsonlWriter: writer as unknown as JSONLWriter, queryCache: new QueryCache({ defaultTTL: 0, maxSize: 1 }) };
    // No extension, no hooks: planning must not re-enter interceptors or guards.
    const service = new TaskService(new ProjectRepository(deps), new TaskRepository(deps), new DAGService());
    const p = intent.payload;
    const entityId = intent.entityId ?? '';
    switch (intent.kind) {
      case 'createTask': await service.createTask(intent.projectId, p as unknown as CreateTaskData); break;
      case 'updateTask': await service.updateTaskCompound({ ...(p as unknown as TaskUpdateMutation), taskId: entityId }); break;
      case 'moveTask': await service.moveTask(entityId, { projectId: p.projectId as string | undefined, parentTaskId: p.parentTaskId as string | null | undefined }); break;
      case 'deleteTask': await service.deleteTask(entityId); break;
      case 'updateProject': await service.updateProject(intent.projectId, p as UpdateProjectData); break;
      case 'archiveProject': await service.archiveProject(intent.projectId); break;
      case 'deleteProject': await service.deleteProject(intent.projectId); break;
      case 'linkNote': await service.linkNote(entityId, String(p.notePath), (p.linkType as LinkType | undefined) ?? 'reference'); break;
      case 'unlinkNote': await service.unlinkNote(entityId, String(p.notePath)); break;
      case 'addDependency': await service.addDependency(entityId, String(p.dependsOnTaskId)); break;
      case 'removeDependency': await service.removeDependency(entityId, String(p.dependsOnTaskId)); break;
    }
    return { events: writer.events, after: await readSnapshot(clone.cache, intent.projectId) };
  } finally {
    clone.dispose();
  }
}
