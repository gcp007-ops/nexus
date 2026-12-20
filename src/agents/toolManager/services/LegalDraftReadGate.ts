import { normalizePath, type App } from 'obsidian';
import { ContentOperations } from '../../contentManager/utils/ContentOperations';
import type { CommonResult } from '../../../types';
import type { ToolBatchExecutionOptions } from './ToolBatchExecutionService';
import type { ToolContext } from '../types';

const ROOT = ['contextos', 'advocacia', 'pecas'].join('/');
const REQUIRED_READS = [
  'Persona-Advocacia.md',
  'Regras-Base-Advocacia.md',
  'Kit-Lateral-Advocacia.md',
].map(name => `_Base/Workflows/Advocacia/${name}`);
const MAX_EXECUTORS = 256;

type ReadReceipts = ReadonlyMap<string, string>;

export function matchesProtectedLegalDraft(value: unknown, includesAncestors = false): boolean {
  if (typeof value !== 'string' || !value.trim()) return false;
  // Also match paths on case-insensitive filesystems and Windows aliases.
  const segments: string[] = [];
  for (const part of normalizePath(value).toLowerCase().split('/')) {
    const trimmed = part.replace(/ +$/, '');
    if (trimmed === '..') segments.pop();
    else {
      const segment = trimmed.replace(/\.+$/, '');
      if (segment) segments.push(segment);
    }
  }
  const path = segments.join('/');
  return path === ROOT || path.startsWith(ROOT + '/')
    || (includesAncestors && (path === '' || ROOT.startsWith(path + '/')));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function targetsProtectedLegalDraft(
  agent: string,
  tool: string,
  params: Record<string, unknown>
): boolean {
  switch (agent) {
    case 'contentManager':
    case 'canvasManager':
    case 'baseManager':
      return matchesProtectedLegalDraft(params.path);
    case 'storageManager':
      if (tool === 'move') {
        return matchesProtectedLegalDraft(params.path, true) || matchesProtectedLegalDraft(params.newPath, true);
      }
      if (tool === 'copy') return matchesProtectedLegalDraft(params.newPath, true);
      return matchesProtectedLegalDraft(params.path, tool === 'archive');
    case 'composer':
    case 'data':
    case 'webTools':
      return matchesProtectedLegalDraft(params.outputPath);
    case 'ingestManager':
      // Ingestion saves its generated note and assets beside the input.
      return typeof params.filePath === 'string'
        && matchesProtectedLegalDraft(params.filePath.replace(/\.[^./]+$/, ''));
    case 'promptManager':
      if (tool === 'generateImage') return matchesProtectedLegalDraft(params.savePath);
      if (tool === 'generateAudio' || tool === 'generateVideo') {
        return matchesProtectedLegalDraft(params.outputPath);
      }
      return tool === 'execute' && Array.isArray(params.prompts) && params.prompts.some(prompt =>
        isRecord(prompt) && (matchesProtectedLegalDraft(prompt.savePath)
          || (isRecord(prompt.action) && matchesProtectedLegalDraft(prompt.action.targetPath))));
    default:
      return false;
  }
}

/** Process-local evidence, scoped to the application and trusted executor session. */
export class LegalDraftReadGate {
  private static readonly receiptsByApp = new WeakMap<App, Map<string, ReadReceipts>>();
  private readonly receipts: Map<string, ReadReceipts>;

  constructor(private readonly app: App) {
    this.receipts = LegalDraftReadGate.receiptsByApp.get(app) ?? new Map<string, ReadReceipts>();
    LegalDraftReadGate.receiptsByApp.set(app, this.receipts);
  }

  beginBatch(context: ToolContext, options: ToolBatchExecutionOptions): LegalDraftBatch | undefined {
    if (this.app.vault?.getName?.().trim().toLowerCase() !== 'thinkbox') return;
    const origin = options.operationOrigin ?? 'external-mcp';
    const executor = options.operationScopeId ?? options.conversationId ?? '';
    const identity = JSON.stringify([context.sessionId, origin, executor]);
    const identifiable = Boolean(context.sessionId && (origin !== 'subagent' || executor));
    const previous = identifiable ? this.receipts.get(identity) : undefined;
    return new LegalDraftBatch(this.app, previous, readings => {
      if (!identifiable || readings.size === 0) return;
      // Merge any receipts published by independent batches in the same session.
      const next = new Map([...(this.receipts.get(identity) ?? []), ...readings]);
      this.receipts.delete(identity);
      this.receipts.set(identity, next);
      if (this.receipts.size > MAX_EXECUTORS) {
        const oldest = this.receipts.keys().next().value;
        if (oldest !== undefined) this.receipts.delete(oldest);
      }
    });
  }
}

export class LegalDraftBatch {
  private readonly readings = new Map<string, string>();

  constructor(
    private readonly app: App,
    private readonly previous: ReadReceipts | undefined,
    private readonly publish: (readings: ReadReceipts) => void
  ) {}

  async recordRead(params: Record<string, unknown>, result: CommonResult): Promise<void> {
    if (!result.success || typeof params.path !== 'string' || !isRecord(result.data)) return;
    const path = normalizePath(params.path).replace(/^\/+/, '');
    if (!REQUIRED_READS.includes(path) || result.data.startLine !== 1) return;
    const text = await this.currentContent(path);
    if (text === undefined) return;
    const lines = text.split('\n');
    if (result.data.endLine !== lines.length) return;
    const numbered = lines.map((line, index) => `${index + 1}: ${line}`).join('\n');
    if (result.data.content === numbered) this.readings.set(path, text);
  }

  async checkWrite(): Promise<string | undefined> {
    const missing = await Promise.all(REQUIRED_READS.map(async path => {
      const read = this.previous?.get(path);
      return read === undefined || read !== await this.currentContent(path) ? path : undefined;
    }));
    const required = missing.filter(path => path !== undefined);
    if (!required.length) return undefined;
    return 'TB-R122. Leia integralmente as versões vigentes com content read <caminho> 1 em chamada anterior, na mesma sessão e pelo mesmo executor. Leituras pendentes: ' + required.join(', ');
  }

  finish(): void {
    this.publish(this.readings);
  }

  private async currentContent(path: string): Promise<string | undefined> {
    try {
      return await ContentOperations.readContent(this.app, path);
    } catch {
      // An unavailable source never authorizes a protected write.
      return undefined;
    }
  }
}
