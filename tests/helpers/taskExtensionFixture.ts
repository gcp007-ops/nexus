/** Native SQLite fixture for the extension point. Only JSONL is emulated. */
import { SQLiteTransactionCoordinator } from '../../src/database/storage/SQLiteTransactionCoordinator';
import type { SQLiteCacheManager } from '../../src/database/storage/SQLiteCacheManager';

// The installed @types/node predates node:sqlite, available in the test runtime (Node >= 22.5).
interface Statement { all(...p: unknown[]): Record<string, unknown>[]; get(...p: unknown[]): Record<string, unknown> | undefined; run(...p: unknown[]): { changes: number } }
interface NativeDB { exec(sql: string): void; prepare(sql: string): Statement; close(): void }
const NativeDatabase = (require('node:sqlite') as { DatabaseSync: new (path: string, options?: unknown) => NativeDB }).DatabaseSync;
const TABLES = ['workspaces', 'projects', 'tasks', 'task_dependencies', 'task_note_links', 'applied_events'];
const SCHEMA = [
  'CREATE TABLE workspaces(id TEXT PRIMARY KEY,name TEXT)',
  'CREATE TABLE projects(id TEXT PRIMARY KEY,workspaceId TEXT,name TEXT,description TEXT,status TEXT,created INTEGER,updated INTEGER,metadataJson TEXT)',
  'CREATE TABLE tasks(id TEXT PRIMARY KEY,projectId TEXT,workspaceId TEXT,parentTaskId TEXT,title TEXT,description TEXT,status TEXT,priority TEXT,created INTEGER,updated INTEGER,completedAt INTEGER,dueDate INTEGER,assignee TEXT,tagsJson TEXT,metadataJson TEXT)',
  'CREATE TABLE task_dependencies(taskId TEXT,dependsOnTaskId TEXT,created INTEGER,PRIMARY KEY(taskId,dependsOnTaskId))',
  'CREATE TABLE task_note_links(taskId TEXT,notePath TEXT,linkType TEXT,created INTEGER,PRIMARY KEY(taskId,notePath))',
  'CREATE TABLE applied_events(eventId TEXT PRIMARY KEY)'
].join(';');

export class RealCache {
  readonly db = new NativeDatabase(':memory:', { enableForeignKeyConstraints: false });
  private serial = new SQLiteTransactionCoordinator();
  constructor() { this.db.exec(SCHEMA); }
  query<T>(sql: string, p: unknown[] = []): Promise<T[]> { return Promise.resolve(this.db.prepare(sql).all(...p) as T[]); }
  queryOne<T>(sql: string, p: unknown[] = []): Promise<T | null> { return Promise.resolve((this.db.prepare(sql).get(...p) as T | undefined) ?? null); }
  run(sql: string, p: unknown[] = []): Promise<unknown> { return Promise.resolve(this.db.prepare(sql).run(...p)); }
  transaction<T>(fn: () => Promise<T>): Promise<T> { return this.serial.run(async () => this.db.exec('BEGIN'), async () => this.db.exec('COMMIT'), async () => this.db.exec('ROLLBACK'), fn); }
  exclusive<T>(fn: () => Promise<T>): Promise<T> { return this.serial.exclusive(fn); }
  async isEventApplied(id: string): Promise<boolean> { return (await this.queryOne('SELECT eventId FROM applied_events WHERE eventId = ?', [id])) !== null; }
  async markEventApplied(id: string): Promise<void> { await this.run('INSERT OR IGNORE INTO applied_events VALUES (?)', [id]); }
  createPlanningClone(): { cache: SQLiteCacheManager; dispose(): void } {
    const clone = new RealCache();
    for (const table of TABLES) {
      for (const row of this.db.prepare('SELECT * FROM ' + table).all()) {
        const keys = Object.keys(row);
        clone.db.prepare('INSERT INTO ' + table + ' (' + keys.join(',') + ') VALUES (' + keys.map(() => '?').join(',') + ')').run(...keys.map(k => row[k]));
      }
    }
    return { cache: clone as unknown as SQLiteCacheManager, dispose: () => clone.db.close() };
  }
  async seed(): Promise<void> {
    await this.run("INSERT INTO workspaces VALUES ('w','Workspace')");
    for (const p of ['p', 'q']) await this.run("INSERT INTO projects VALUES (?,'w',?,NULL,'active',1,1,NULL)", [p, p]);
    for (const t of ['t', 'u']) await this.run("INSERT INTO tasks(id,projectId,workspaceId,title,status,priority,created,updated) VALUES (?,'p','w',?,'todo','medium',1,1)", [t, t]);
    await this.run("INSERT INTO tasks(id,projectId,workspaceId,title,status,priority,created,updated) VALUES ('x','q','w','x','todo','medium',1,1)");
  }
  dump(): string { return JSON.stringify(TABLES.map(t => this.db.prepare('SELECT * FROM ' + t + ' ORDER BY 1').all())); }
}

/** JSONL stand-in recording appended lines per path. */
export function recordingWriter() {
  const lines: Array<{ path: string; event: Record<string, unknown> }> = [];
  return {
    lines,
    deleteStream: jest.fn(async () => undefined),
    getDeviceId: () => 'dev',
    listFiles: jest.fn(async (sub: string) => [...new Set(lines.map(l => l.path))].filter(p => p.startsWith(sub + '/'))),
    readEvents: jest.fn(async (path: string) => lines.filter(l => l.path === path).map(l => l.event)),
    appendPreparedEvents: jest.fn(async (path: string, events: Array<Record<string, unknown>>) => { for (const event of events) lines.push({ path, event }); }),
    appendEvent: jest.fn(async (path: string, data: Record<string, unknown>) => { const event = { ...data, id: 'w-' + lines.length, deviceId: 'dev', timestamp: 1 }; lines.push({ path, event }); return event; }),
    appendPreparedEvent: jest.fn(async (path: string, event: Record<string, unknown>) => { const stamped = { ...event, deviceId: 'dev', timestamp: 2 }; lines.push({ path, event: stamped }); return stamped; })
  };
}
